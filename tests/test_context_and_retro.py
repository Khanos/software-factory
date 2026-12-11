import json
import subprocess
import tempfile
import unittest
from pathlib import Path

from factory.lib.context import ensure_repo_context
from factory.lib.decisions import extract_artifact_block
from factory.lib.orchestrator import build_stage_prompt, validate_report
from factory.lib.retro import append_unique_lessons, apply_retro_outputs, should_run_retro
from factory.lib.router import resolve_stage


REPO = Path(__file__).resolve().parents[1]
CONFIG = json.loads((REPO / "factory" / "config.json").read_text(encoding="utf-8"))


class TestContextIndexingAndRetro(unittest.TestCase):
    def test_index_sh_generates_repo_context_and_exits_zero(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / ".repo-context.md"
            res = subprocess.run(
                ["bash", str(REPO / "factory" / "index.sh")],
                cwd=REPO,
                env={**dict(__import__("os").environ), "FACTORY_CONTEXT_OUT": str(out)},
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertTrue(out.is_file())
            self.assertIn("# Repository Context Map", out.read_text(encoding="utf-8"))

    def test_ensure_repo_context_runs_only_when_hash_changes(self):
        with tempfile.TemporaryDirectory() as tmp:
            jobs_dir = Path(tmp) / "jobs"
            jobs_dir.mkdir()
            calls = []
            current_sha = ["aaa1111"]

            def fake_git(_repo, *args):
                return 0, current_sha[0], ""

            def fake_index(_script, _repo, output_path):
                calls.append(current_sha[0])
                output_path.write_text(f"# Context {current_sha[0]}\n", encoding="utf-8")
                return 0, "", ""

            # First run: missing .context-hash -> runs indexer
            r1 = ensure_repo_context(REPO, jobs_dir, CONFIG, git_fn=fake_git, run_index_fn=fake_index)
            self.assertTrue(r1["indexed"])
            self.assertEqual(calls, ["aaa1111"])
            self.assertEqual((jobs_dir / ".context-hash").read_text(encoding="utf-8").strip(), "aaa1111")

            # Second run: same hash -> skipped
            r2 = ensure_repo_context(REPO, jobs_dir, CONFIG, git_fn=fake_git, run_index_fn=fake_index)
            self.assertFalse(r2["indexed"])
            self.assertTrue(r2["skipped"])
            self.assertEqual(calls, ["aaa1111"])

            # Third run: new hash -> re-indexed
            current_sha[0] = "bbb2222"
            r3 = ensure_repo_context(REPO, jobs_dir, CONFIG, git_fn=fake_git, run_index_fn=fake_index)
            self.assertTrue(r3["indexed"])
            self.assertEqual(calls, ["aaa1111", "bbb2222"])
            self.assertEqual((jobs_dir / ".context-hash").read_text(encoding="utf-8").strip(), "bbb2222")

    def test_build_stage_prompt_injects_repo_context_for_intake_grill_and_spec(self):
        with tempfile.TemporaryDirectory() as tmp:
            jobs_dir = Path(tmp) / "jobs"
            job_dir = jobs_dir / "001-ctx"
            job_dir.mkdir(parents=True)
            ctx_file = jobs_dir / ".repo-context.md"
            ctx_file.write_text("# Context\n", encoding="utf-8")
            job = {"id": "001-ctx", "issue": 1, "pr": None, "branch": "factory/001-ctx", "worktree": None, "round": 0}

            for role in ("intake", "grill", "spec-writer"):
                prompt = build_stage_prompt(REPO, CONFIG, job, job_dir, role, f"{role}.md", "Body")
                self.assertIn(f"Repo context: {ctx_file}.", prompt)

            builder_prompt = build_stage_prompt(REPO, CONFIG, job, job_dir, "builder", "build.md", "Body")
            self.assertNotIn("Repo context:", builder_prompt)

    def test_extract_artifact_block_parses_investigation_and_plan(self):
        report = (
            "# Spec\n\n## Summary\n- ok\n\n"
            "```markdown investigation\n# Investigation\n- Impacted: factory/bin/run\n```\n\n"
            "```markdown plan\n# Plan\n- [ ] Step 1\n- [ ] Step 2\n```\n"
        )
        inv = extract_artifact_block(report, "investigation")
        plan = extract_artifact_block(report, "plan")
        self.assertIn("Impacted: factory/bin/run", inv)
        self.assertIn("- [ ] Step 1", plan)

    def test_should_run_retro_triggers_on_grill_retries_or_feedback(self):
        with tempfile.TemporaryDirectory() as tmp:
            job_dir = Path(tmp) / "001-simple"
            job_dir.mkdir()
            self.assertFalse(should_run_retro({"round": 1}, job_dir))
            self.assertTrue(should_run_retro({"round": 2}, job_dir))

            (job_dir / "grill-decisions.md").write_text("# Grill\n", encoding="utf-8")
            self.assertTrue(should_run_retro({"round": 1}, job_dir))
            (job_dir / "grill-decisions.md").unlink()

            (job_dir / "feedback-1.md").write_text("# Feedback\n", encoding="utf-8")
            self.assertTrue(should_run_retro({"round": 1}, job_dir))

    def test_retro_routes_to_fast_and_writes_adr_and_deduplicated_lessons(self):
        availability = {
            "providers": {
                "claude": {"available": True, "source": "cli", "models": ["claude-haiku-5-5", "claude-sonnet-5-5"]},
            }
        }
        plan = resolve_stage(CONFIG, availability, "retro")
        self.assertEqual(plan.candidates[0].tier, "fast")

        retro_report = (
            "# Retro: Add OAuth\n\n"
            "## Summary\n- Settled OAuth flow\n- Captured gate pitfall\n\n"
            "```markdown adr\n# ADR: Use PKCE for OAuth\n\n## Decision\nUse PKCE.\n```\n\n"
            "```markdown lessons\n"
            "- Always close HTTP error responses in unittest to avoid ResourceWarning.\n"
            "- Run checks.sh before pushing a branch.\n"
            "```\n"
        )
        validate_report("retro", retro_report, CONFIG)

        with tempfile.TemporaryDirectory() as tmp:
            repo_dir = Path(tmp) / "repo"
            job_dir = repo_dir / "factory" / "jobs" / "001-oauth"
            job_dir.mkdir(parents=True)
            job = {"id": "001-oauth", "title": "Add OAuth login", "round": 2}

            # 1. write_to_repo = True -> sequential ADR in docs/adr/ + lessons in docs/lessons-learned.md
            r1 = apply_retro_outputs(repo_dir, CONFIG, job, job_dir, retro_report)
            self.assertEqual(r1["adr_path"], repo_dir / "docs" / "adr" / "ADR-0001-add-oauth-login.md")
            self.assertTrue(r1["adr_path"].is_file())
            self.assertEqual(len(r1["added_lessons"]), 2)

            # Re-applying same lessons deduplicates completely
            added_again = append_unique_lessons(
                repo_dir / "docs" / "lessons-learned.md",
                "- always close http error responses in unittest to avoid resourcewarning.\n- New unique lesson.\n",
            )
            self.assertEqual(added_again, ["New unique lesson."])

            # Second ADR increments to ADR-0002
            r2 = apply_retro_outputs(repo_dir, CONFIG, job, job_dir, retro_report)
            self.assertEqual(r2["adr_path"], repo_dir / "docs" / "adr" / "ADR-0002-add-oauth-login.md")

            # 2. write_to_repo = False -> writes into job folder instead of repo docs/
            local_cfg = {**CONFIG, "retro": {"adr_dir": "docs/adr", "lessons_file": "docs/lessons-learned.md", "write_to_repo": False}}
            r3 = apply_retro_outputs(repo_dir, local_cfg, job, job_dir, retro_report)
            self.assertEqual(r3["adr_path"], job_dir / "adr.md")
            self.assertTrue((job_dir / "adr.md").is_file())
            self.assertTrue((job_dir / "lessons-learned.md").is_file())


if __name__ == "__main__":
    unittest.main()
