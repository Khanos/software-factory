import json
import tempfile
import unittest
from pathlib import Path

from factory.lib.adapters import build_invocation, classify_error, parse_invocation_result
from factory.lib.router import ExecutionTarget


PROVIDERS_CFG = {
    "claude": {"kind": "claude-cli", "binary": "claude", "supports_effort": True},
    "codex": {"kind": "codex-cli", "binary": "codex", "supports_effort": True},
    "gemini": {"kind": "gemini-cli", "binary": "gemini", "supports_effort": False},
    "openai-compat": {
        "kind": "openai-compat",
        "binary": "codex",
        "base_url": "http://localhost:11434/v1",
        "api_key_env": "OLLAMA_API_KEY",
        "supports_effort": False,
    },
}


class TestAdapters(unittest.TestCase):
    def test_builds_claude_codex_gemini_and_openai_compat_invocations(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = Path(tmp)
            worktree = tmp_dir / "wt"
            worktree.mkdir()

            claude_inv = build_invocation(
                PROVIDERS_CFG["claude"],
                ExecutionTarget("claude", "claude-opus-5-5", "high", "frontier"),
                access="read-only",
                worktree=worktree,
                scratch_dir=tmp_dir,
            )
            self.assertEqual(claude_inv.argv[0], "claude")
            self.assertIn("--model", claude_inv.argv)
            self.assertIn("claude-opus-5-5", claude_inv.argv)
            self.assertIn("--effort", claude_inv.argv)
            self.assertIn("high", claude_inv.argv)
            self.assertEqual(claude_inv.effort_applied, "high")

            codex_inv = build_invocation(
                PROVIDERS_CFG["codex"],
                ExecutionTarget("codex", "gpt-5.4", "medium", "standard"),
                access="workspace-write",
                worktree=worktree,
                scratch_dir=tmp_dir,
            )
            self.assertEqual(codex_inv.argv[0], "codex")
            self.assertIn("workspace-write", codex_inv.argv)
            self.assertIn('model_reasoning_effort="medium"', codex_inv.argv)
            self.assertEqual(codex_inv.effort_applied, "medium")

            gemini_inv = build_invocation(
                PROVIDERS_CFG["gemini"],
                ExecutionTarget("gemini", "gemini-2.5-flash", "low", "fast"),
                access="read-only",
                worktree=worktree,
                scratch_dir=tmp_dir,
            )
            self.assertEqual(gemini_inv.argv[0], "gemini")
            self.assertIn("gemini-2.5-flash", gemini_inv.argv)
            self.assertEqual(gemini_inv.effort_applied, "unsupported")

            compat_inv = build_invocation(
                PROVIDERS_CFG["openai-compat"],
                ExecutionTarget("openai-compat", "qwen3-coder", "low", "fast"),
                access="workspace-write",
                worktree=worktree,
                scratch_dir=tmp_dir,
            )
            self.assertEqual(compat_inv.argv[0], "codex")
            self.assertTrue(any("http://localhost:11434/v1" in a for a in compat_inv.argv))
            self.assertEqual(compat_inv.effort_applied, "unsupported")

    def test_parses_claude_and_codex_reports_and_usage(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = Path(tmp)
            claude_inv = build_invocation(
                PROVIDERS_CFG["claude"],
                ExecutionTarget("claude", "claude-sonnet-5-5", "medium", "standard"),
                access="read-only",
                worktree=tmp_dir,
                scratch_dir=tmp_dir,
            )
            stdout = json.dumps({
                "result": "VERDICT: PASS\n\n## Summary\n- Looks good.",
                "usage": {"input_tokens": 1200, "output_tokens": 300, "cache_read_input_tokens": 500},
            })
            parsed = parse_invocation_result(claude_inv, exit_code=0, stdout=stdout, stderr="")
            self.assertTrue(parsed.ok)
            self.assertTrue(parsed.report.startswith("VERDICT: PASS"))
            self.assertEqual(parsed.usage["input_tokens"], 1200)
            self.assertEqual(parsed.usage["output_tokens"], 300)
            self.assertEqual(parsed.usage["cache_read_tokens"], 500)

            codex_inv = build_invocation(
                PROVIDERS_CFG["codex"],
                ExecutionTarget("codex", "gpt-5.4", "medium", "standard"),
                access="read-only",
                worktree=tmp_dir,
                scratch_dir=tmp_dir,
            )
            codex_inv.result_file.write_text(
                json.dumps({"report": "APPROVE\n\n## Summary\n- All checks pass."}),
                encoding="utf-8",
            )
            codex_stdout = json.dumps({
                "type": "turn.completed",
                "usage": {"input_tokens": 1000, "cached_input_tokens": 200, "output_tokens": 150},
            })
            parsed_codex = parse_invocation_result(codex_inv, exit_code=0, stdout=codex_stdout, stderr="")
            self.assertTrue(parsed_codex.ok)
            self.assertTrue(parsed_codex.report.startswith("APPROVE"))
            self.assertEqual(parsed_codex.usage["input_tokens"], 800)
            self.assertEqual(parsed_codex.usage["cache_read_tokens"], 200)
            self.assertEqual(parsed_codex.usage["output_tokens"], 150)

    def test_classifies_provider_errors_versus_task_errors(self):
        self.assertEqual(classify_error(1, "", "Error 429: rate limit exceeded"), ("provider_rate_limit", True))
        self.assertEqual(classify_error(1, "", "401 Unauthorized: invalid API key"), ("provider_auth", True))
        self.assertEqual(classify_error(124, "", "command timed out"), ("provider_timeout", True))
        self.assertEqual(classify_error(1, "", "503 Service Unavailable"), ("provider_outage", True))
        self.assertEqual(classify_error(1, "", "insufficient_quota"), ("provider_quota", True))
        self.assertEqual(classify_error(0, "", "", invalid_report=True), ("task_invalid_report", False))

    def test_default_model_omits_model_flag_and_classifies_unsupported_and_deprecated(self):
        with tempfile.TemporaryDirectory() as tmp:
            inv = build_invocation(
                {"kind": "codex-cli", "binary": "codex", "supports_effort": True},
                ExecutionTarget(provider="codex", model="default", tier="standard", effort="medium"),
                access="read-only",
                worktree=Path(tmp),
                scratch_dir=Path(tmp),
            )
            self.assertNotIn("--model", inv.argv)

        self.assertEqual(
            classify_error(1, "", "The 'gpt-5.4' model is not supported when using Codex with a ChatGPT account."),
            ("provider_model_unsupported", True),
        )
        self.assertEqual(
            classify_error(1, "", "This client is no longer supported for Gemini Code Assist for individuals."),
            ("provider_auth_deprecated", True),
        )


if __name__ == "__main__":
    unittest.main()
