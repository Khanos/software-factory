import json
import tempfile
import unittest
from pathlib import Path

from factory.lib.logging import read_routing_events
from factory.lib.orchestrator import FactoryError, execute_stage, validate_report


CONFIG = {
    "base_branch": "main",
    "ports": {"base": 5100, "step": 10},
    "routing": {"low": {"code": "fast"}, "medium": {"code": "standard"}, "high": {"code": "frontier"}},
    "surface_reviewers": {"ui": {"ux": "standard", "ui": "fast"}, "security": {"security": "frontier"}},
    "providers": {
        "claude": {"kind": "claude-cli", "binary": "claude", "supports_effort": True},
        "codex": {"kind": "codex-cli", "binary": "codex", "supports_effort": True},
    },
    "tiers": {
        "standard": [
            {"provider": "claude", "model": "claude-sonnet-5-5"},
            {"provider": "codex", "model": "gpt-5.4"},
        ],
    },
    "stage_routing": {
        "builder": {"medium": {"tier": "standard", "effort": "medium"}},
        "reviewer-code": {"medium": {"tier": "standard", "effort": "medium"}},
    },
    "prices_usd_per_mtok": {
        "claude-sonnet-5-5": {"input": 2.0, "output": 10.0, "cache_read": 0.2, "cache_write": 2.5},
        "gpt-5.4": {"input": 2.5, "output": 10.0, "cache_read": 0.25, "cache_write": 2.5},
    },
}

AVAILABILITY = {
    "probed_at": 1000.0,
    "providers": {
        "claude": {"available": True, "models": ["claude-sonnet-5-5"]},
        "codex": {"available": True, "models": ["gpt-5.4"]},
    },
}


def _make_repo(tmp_path: Path):
    agents = tmp_path / "factory" / "agents"
    agents.mkdir(parents=True)
    (agents / "builder.md").write_text(
        "---\nname: builder\ndescription: Build\naccess: workspace-write\n---\nBuild it.\n",
        encoding="utf-8",
    )
    (agents / "reviewer-code.md").write_text(
        "---\nname: reviewer-code\ndescription: Review\naccess: read-only\n---\nReview it.\n",
        encoding="utf-8",
    )
    job_dir = tmp_path / "factory" / "jobs" / "001-demo"
    job_dir.mkdir(parents=True)
    worktree = tmp_path / ".worktrees" / "001-demo"
    worktree.mkdir(parents=True)
    job = {
        "id": "001-demo",
        "issue": 1,
        "pr": None,
        "branch": "factory/001-demo",
        "worktree": str(worktree),
        "round": 1,
        "intake": {"complexity": "medium", "risk": "medium", "surfaces": []},
    }
    return tmp_path, job_dir, worktree, job


class TestOrchestratorExecution(unittest.TestCase):
    def test_builder_provider_error_resets_worktree_opens_circuit_and_falls_back(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo, job_dir, worktree, job = _make_repo(Path(tmp))
            unhealthy: set[tuple[str, str]] = set()
            git_calls: list[tuple[str, ...]] = []

            def fake_git(cwd: Path, *args: str) -> str:
                git_calls.append(args)
                if args == ("rev-parse", "HEAD"):
                    return "abc1234\n"
                return ""

            def fake_exec(invocation, prompt: str):
                if invocation.target.provider == "claude":
                    return 1, "", "HTTP 429 rate limit exceeded"
                invocation.result_file.write_text(
                    json.dumps({"report": "STATUS: READY\n\n## Summary\n- Built cleanly."}),
                    encoding="utf-8",
                )
                stdout = json.dumps({
                    "type": "turn.completed",
                    "usage": {"input_tokens": 500, "cached_input_tokens": 100, "output_tokens": 200},
                })
                return 0, stdout, ""

            report, target = execute_stage(
                repo=repo,
                config=CONFIG,
                availability=AVAILABILITY,
                job=job,
                job_dir=job_dir,
                role="builder",
                output_file="build.md",
                unhealthy=unhealthy,
                exec_fn=fake_exec,
                git_fn=fake_git,
            )

            self.assertTrue(report.startswith("STATUS: READY"))
            self.assertEqual(target.provider, "codex")
            self.assertIn(("claude", "claude-sonnet-5-5"), unhealthy)
            # Worktree was reset and cleaned before fallback builder ran
            self.assertIn(("reset", "--hard", "abc1234"), git_calls)
            self.assertIn(("clean", "-fd"), git_calls)

            events = read_routing_events(job_dir)
            self.assertEqual(len(events), 2)
            self.assertEqual(events[0]["status"], "error")
            self.assertEqual(events[0]["error_class"], "provider_rate_limit")
            self.assertEqual(events[0]["action"], "fallback")
            self.assertEqual(events[1]["status"], "ok")
            self.assertEqual(events[1]["provider"], "codex")
            self.assertIn("probe_snapshot", events[1])

    def test_validate_report_accepts_legacy_intake_without_complexity(self):
        legacy = "DECISION: ACCEPT\nRISK: medium\nSURFACES: none\nRESCOPED: no\n\n## Summary\n- ok\n"
        out = validate_report("intake", legacy, CONFIG)
        self.assertTrue(out.startswith("DECISION: ACCEPT"))

    def test_invalid_report_fails_fast_without_fallback_or_circuit_trip(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo, job_dir, _, job = _make_repo(Path(tmp))
            unhealthy: set[tuple[str, str]] = set()
            calls = 0

            def fake_exec(invocation, prompt: str):
                nonlocal calls
                calls += 1
                return 0, json.dumps({"result": "Not a valid review header"}), ""

            with self.assertRaises(FactoryError):
                execute_stage(
                    repo=repo,
                    config=CONFIG,
                    availability=AVAILABILITY,
                    job=job,
                    job_dir=job_dir,
                    role="reviewer-code",
                    output_file="review-code.md",
                    unhealthy=unhealthy,
                    exec_fn=fake_exec,
                    git_fn=lambda cwd, *a: "",
                )

            self.assertEqual(calls, 1)
            self.assertEqual(unhealthy, set())
            events = read_routing_events(job_dir)
            self.assertEqual(len(events), 1)
            self.assertEqual(events[0]["error_class"], "task_invalid_report")
            self.assertEqual(events[0]["action"], "fail_fast")


if __name__ == "__main__":
    unittest.main()
