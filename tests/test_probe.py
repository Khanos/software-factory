import tempfile
import unittest
from pathlib import Path
from unittest.mock import MagicMock

from factory.lib.probe import probe_providers


SAMPLE_CONFIG = {
    "providers": {
        "claude": {
            "kind": "claude-cli",
            "binary": "claude",
            "auth_check": ["claude", "auth", "status"],
            "models": ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"],
        },
        "codex": {
            "kind": "codex-cli",
            "binary": "codex",
            "models": ["gpt-5.4", "gpt-5.4-mini"],
        },
        "openai-compat": {
            "kind": "openai-compat",
            "binary": "codex",
            "base_url": "http://localhost:11434/v1",
            "api_key_env": "OLLAMA_API_KEY",
            "models": ["qwen3-coder", "llama3.3"],
        },
    },
    "probe": {
        "timeout_seconds": 3,
        "cache_ttl_seconds": 300,
    },
}


class TestProbeProviders(unittest.TestCase):
    def test_detects_missing_binary_and_available_catalog(self):
        which = lambda name: "/usr/bin/codex" if name == "codex" else None
        run_cmd = MagicMock(return_value=(0, "", ""))
        fetch_json = MagicMock(side_effect=OSError("connection refused"))

        with tempfile.TemporaryDirectory() as tmp:
            snapshot = probe_providers(
                SAMPLE_CONFIG,
                which=which,
                run_cmd=run_cmd,
                fetch_json=fetch_json,
                env={},
                cache_path=Path(tmp) / "probe-cache.json",
                now=1000.0,
            )

        self.assertFalse(snapshot["providers"]["claude"]["available"])
        self.assertEqual(snapshot["providers"]["claude"]["reason"], "binary_not_found")
        self.assertEqual(snapshot["providers"]["claude"]["models"], [])

        self.assertTrue(snapshot["providers"]["codex"]["available"])
        self.assertEqual(snapshot["providers"]["codex"]["models"], ["gpt-5.4", "gpt-5.4-mini"])
        self.assertEqual(snapshot["providers"]["codex"]["source"], "catalog")

        # openai-compat falls back to configured catalog when live /models fails
        self.assertTrue(snapshot["providers"]["openai-compat"]["available"])
        self.assertEqual(snapshot["providers"]["openai-compat"]["models"], ["qwen3-coder", "llama3.3"])
        self.assertEqual(snapshot["providers"]["openai-compat"]["source"], "catalog_fallback")

    def test_auth_check_failure_marks_provider_unavailable(self):
        which = lambda name: f"/usr/bin/{name}"
        run_cmd = MagicMock(return_value=(1, "", "not logged in"))

        with tempfile.TemporaryDirectory() as tmp:
            snapshot = probe_providers(
                SAMPLE_CONFIG,
                which=which,
                run_cmd=run_cmd,
                fetch_json=MagicMock(side_effect=OSError("offline")),
                env={},
                cache_path=Path(tmp) / "probe-cache.json",
                now=1000.0,
            )

        self.assertFalse(snapshot["providers"]["claude"]["available"])
        self.assertEqual(snapshot["providers"]["claude"]["reason"], "auth_failed")
        self.assertEqual(snapshot["providers"]["claude"]["models"], [])

    def test_live_model_list_filters_openai_compat_and_caches_within_ttl(self):
        which = lambda name: f"/usr/bin/{name}"
        run_cmd = MagicMock(return_value=(0, "authenticated", ""))
        fetch_json = MagicMock(return_value={"data": [{"id": "qwen3-coder"}]})

        with tempfile.TemporaryDirectory() as tmp:
            cache_path = Path(tmp) / "probe-cache.json"
            first = probe_providers(
                SAMPLE_CONFIG,
                which=which,
                run_cmd=run_cmd,
                fetch_json=fetch_json,
                env={"OLLAMA_API_KEY": "test-key"},
                cache_path=cache_path,
                now=1000.0,
            )
            self.assertEqual(first["providers"]["openai-compat"]["models"], ["qwen3-coder"])
            self.assertEqual(first["providers"]["openai-compat"]["source"], "live")
            self.assertEqual(fetch_json.call_count, 1)

            # Second call within TTL reuses cache without calling fetch_json again
            second = probe_providers(
                SAMPLE_CONFIG,
                which=which,
                run_cmd=run_cmd,
                fetch_json=fetch_json,
                env={"OLLAMA_API_KEY": "test-key"},
                cache_path=cache_path,
                now=1100.0,
            )
            self.assertEqual(second["providers"]["openai-compat"]["models"], ["qwen3-coder"])
            self.assertEqual(fetch_json.call_count, 1)

            # Call after TTL expires probes again
            probe_providers(
                SAMPLE_CONFIG,
                which=which,
                run_cmd=run_cmd,
                fetch_json=fetch_json,
                env={"OLLAMA_API_KEY": "test-key"},
                cache_path=cache_path,
                now=1400.0,
            )
            self.assertEqual(fetch_json.call_count, 2)

    def test_health_check_filters_unsupported_codex_models_and_flags_deprecated_gemini_auth(self):
        cfg = {
            "providers": {
                "codex": {
                    "kind": "codex-cli",
                    "binary": "codex",
                    "health_check": [
                        "codex", "-a", "never", "exec", "--ephemeral", "--skip-git-repo-check",
                        "--sandbox", "read-only", "--model", "{model}", "Reply with OK",
                    ],
                    "models": ["default", "gpt-5.4", "gpt-5.4-mini"],
                },
                "gemini": {
                    "kind": "gemini-cli",
                    "binary": "gemini",
                    "health_check": ["gemini", "-p", "Reply with OK", "--output-format", "json"],
                    "models": ["gemini-2.5-pro", "gemini-2.5-flash"],
                },
            },
            "probe": {"timeout_seconds": 5, "cache_ttl_seconds": 300},
        }
        which = lambda name: f"/usr/bin/{name}"

        def fake_run_cmd(argv, _timeout):
            if argv[0] == "codex":
                if "--model" in argv:
                    model = argv[argv.index("--model") + 1]
                    return 1, "", f"The '{model}' model is not supported when using Codex with a ChatGPT account."
                return 0, "OK", ""
            if argv[0] == "gemini":
                return 1, "", "This client is no longer supported for Gemini Code Assist for individuals. Please migrate to Antigravity."
            return 0, "", ""

        with tempfile.TemporaryDirectory() as tmp:
            snapshot = probe_providers(
                cfg,
                which=which,
                run_cmd=fake_run_cmd,
                env={},
                cache_path=Path(tmp) / "probe-cache.json",
                now=2000.0,
            )

        codex = snapshot["providers"]["codex"]
        self.assertTrue(codex["available"])
        self.assertEqual(codex["models"], ["default"])
        self.assertEqual(codex["source"], "health_check")

        gemini = snapshot["providers"]["gemini"]
        self.assertFalse(gemini["available"])
        self.assertTrue(gemini["reason"].startswith("auth_deprecated:"))
        self.assertEqual(gemini["models"], [])


if __name__ == "__main__":
    unittest.main()
