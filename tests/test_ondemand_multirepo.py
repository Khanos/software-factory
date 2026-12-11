import importlib.machinery
import importlib.util
import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path

from factory.lib.context import ensure_repos_context
from factory.lib.paths import (
    discover_target_repos,
    job_worktree_path,
    resolve_jobs_dir,
    resolve_repo_script,
)


REPO = Path(__file__).resolve().parents[1]
CONFIG = json.loads((REPO / "factory" / "config.json").read_text(encoding="utf-8"))


def _load_job_mod():
    loader = importlib.machinery.SourceFileLoader("factory_job_ondemand_test", str(REPO / "factory" / "bin" / "job"))
    spec = importlib.util.spec_from_loader("factory_job_ondemand_test", loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


class TestOnDemandAndMultiRepo(unittest.TestCase):
    def test_resolve_jobs_dir_local_vs_global(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            fake_home = root / "factory-home"
            local_repo = root / "local-repo"
            plain_repo = root / "plain-repo"
            (local_repo / "factory").mkdir(parents=True)
            (local_repo / "factory" / "config.json").write_text("{}", encoding="utf-8")
            plain_repo.mkdir()

            orig_env = os.environ.pop("FACTORY_JOBS_DIR", None)
            try:
                self.assertEqual(resolve_jobs_dir(cwd=local_repo, factory_home=fake_home), local_repo / "factory" / "jobs")
                self.assertEqual(resolve_jobs_dir(cwd=plain_repo, factory_home=fake_home), fake_home / "jobs")
            finally:
                if orig_env is not None:
                    os.environ["FACTORY_JOBS_DIR"] = orig_env

    def test_discover_target_repos_and_script_precedence(self):
        with tempfile.TemporaryDirectory() as tmp:
            ws = Path(tmp) / "workspace"
            repo_a = ws / "api"
            repo_b = ws / "web"
            (repo_a / ".git").mkdir(parents=True)
            (repo_b / ".git").mkdir(parents=True)
            (repo_a / ".factory").mkdir()
            (repo_a / ".factory" / "checks.sh").write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
            (repo_b / "factory").mkdir()
            (repo_b / "factory" / "checks.sh").write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")

            # Parent workspace discovers both child git repos
            discovered = discover_target_repos(cwd=ws)
            self.assertEqual([r["name"] for r in discovered], ["api", "web"])

            # Script precedence: .factory/ -> factory/ -> FACTORY_HOME/factory/
            self.assertEqual(resolve_repo_script(repo_a, "checks.sh", factory_home=REPO), repo_a / ".factory" / "checks.sh")
            self.assertEqual(resolve_repo_script(repo_b, "checks.sh", factory_home=REPO), repo_b / "factory" / "checks.sh")
            self.assertEqual(resolve_repo_script(repo_a, "index.sh", factory_home=REPO), REPO / "factory" / "index.sh")

    def test_ensure_repos_context_indexes_multiple_repos_by_hash(self):
        with tempfile.TemporaryDirectory() as tmp:
            jobs_dir = Path(tmp) / "jobs"
            jobs_dir.mkdir()
            target_repos = [
                {"name": "api", "path": str(Path(tmp) / "api"), "base_branch": "main"},
                {"name": "web", "path": str(Path(tmp) / "web"), "base_branch": "main"},
            ]
            indexed = []

            def fake_git(repo_path, *args):
                return 0, f"sha-{repo_path.name}", ""

            def fake_index(_script, repo_path, out_path):
                indexed.append(repo_path.name)
                out_path.write_text(f"# Map {repo_path.name}\n", encoding="utf-8")
                return 0, "", ""

            r1 = ensure_repos_context(target_repos, jobs_dir, CONFIG, factory_home=REPO, git_fn=fake_git, run_index_fn=fake_index)
            self.assertEqual(indexed, ["api", "web"])
            self.assertTrue(all(x["indexed"] for x in r1))
            merged = (jobs_dir / ".repo-context.md").read_text(encoding="utf-8")
            self.assertIn("Repository: api", merged)
            self.assertIn("Repository: web", merged)

            # Second call with same hashes skips both
            r2 = ensure_repos_context(target_repos, jobs_dir, CONFIG, factory_home=REPO, git_fn=fake_git, run_index_fn=fake_index)
            self.assertEqual(indexed, ["api", "web"])
            self.assertTrue(all(x["skipped"] for x in r2))

    def test_on_demand_create_task_finish_grill_design_md_and_multi_pr_crosslinks(self):
        job_mod = _load_job_mod()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            jobs_dir = root / "jobs"
            repo_a = root / "api"
            repo_b = root / "web"
            (repo_a / ".git").mkdir(parents=True)
            (repo_b / ".git").mkdir(parents=True)

            orig_jobs = job_mod.JOBS
            orig_ensure = job_mod._ensure_worktree
            try:
                job_mod.JOBS = jobs_dir
                job = job_mod.cmd_create_task(
                    "Sync auth across api and web",
                    "Implement shared JWT validation across api and web.",
                    repo_args=[str(repo_a), str(repo_b)],
                )
                self.assertIsNone(job["issue"])
                self.assertEqual([r["name"] for r in job["target_repos"]], ["api", "web"])
                jdir = jobs_dir / job["id"]
                self.assertTrue((jdir / "task.md").is_file())
                self.assertEqual(Path(job["worktree"]), job_worktree_path(jdir, "api"))

                # Stage 1 finish -> writes grill-decisions.md, design-visual.html, AND consolidated design.md
                (jdir / "investigation.md").write_text("# Investigation\n- Touches api/auth.py and web/login.ts\n", encoding="utf-8")
                (jdir / "visual.html").write_text("<!doctype html><html><body>Proto</body></html>\n", encoding="utf-8")
                job["stage"] = "grill"
                job["agents"] = {"code": "fast"}
                job_mod._ensure_worktree = lambda j: None
                updated = job_mod.finish_grill(job, skipped=False)
                self.assertEqual(updated["stage"], "spec")
                self.assertTrue((jdir / "design-visual.html").is_file())
                design_md = (jdir / "design.md").read_text(encoding="utf-8")
                self.assertIn("design-visual.html", design_md)
                self.assertIn("## Target Repositories", design_md)
                self.assertIn("## Investigation", design_md)
                self.assertIn("api/auth.py", design_md)
                self.assertIn("## Settled Decisions", design_md)

                # Stage 3 open PRs across both repos with cross-links (no auto-merge)
                gh_calls = []

                def fake_git(_cwd, *args, check=True):
                    return type("R", (), {"stdout": "", "returncode": 0})()

                def fake_gh(cwd, *args):
                    gh_calls.append((Path(cwd).name, args))
                    if args[:2] == ("pr", "list"):
                        return "[]"
                    if args[:2] == ("pr", "create"):
                        name = Path(cwd).name
                        num = 10 if name == "api" else 20
                        return f"https://github.com/org/{name}/pull/{num}"
                    return ""

                pr_job = job_mod.open_prs_for_job(updated, git_fn=fake_git, gh_fn=fake_gh)
                self.assertEqual(len(pr_job["prs"]), 2)
                self.assertEqual(pr_job["prs"][0]["url"], "https://github.com/org/api/pull/10")
                self.assertEqual(pr_job["prs"][1]["url"], "https://github.com/org/web/pull/20")
                # Cross-link edits were issued for both PRs
                edits = [c for c in gh_calls if c[1][:2] == ("pr", "edit")]
                self.assertEqual(len(edits), 2)
                self.assertIn("https://github.com/org/web/pull/20", edits[0][1][-1])
                self.assertIn("https://github.com/org/api/pull/10", edits[1][1][-1])
            finally:
                job_mod.JOBS = orig_jobs
                job_mod._ensure_worktree = orig_ensure

    def test_install_global_links_both_skill_directories(self):
        with tempfile.TemporaryDirectory() as tmp:
            res = subprocess.run(
                ["bash", str(REPO / "factory" / "bin" / "install-global"), "--home", tmp],
                cwd=REPO,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            agents_link = Path(tmp) / ".agents" / "skills" / "factory"
            claude_link = Path(tmp) / ".claude" / "skills" / "factory"
            self.assertTrue(agents_link.is_symlink())
            self.assertTrue(claude_link.is_symlink())
            self.assertEqual(agents_link.resolve(), (REPO / ".agents" / "skills" / "factory").resolve())
            self.assertEqual(claude_link.resolve(), (REPO / ".agents" / "skills" / "factory").resolve())

    def test_dashboard_html_supports_url_params_design_md_and_pr_ready(self):
        html = (REPO / "factory" / "dashboard.html").read_text(encoding="utf-8")
        self.assertIn("URL_PARAMS.get('job')", html)
        self.assertIn("URL_PARAMS.get('tab')", html)
        self.assertIn("'design.md'", html)
        self.assertIn("'pr-ready'", html)

    def test_global_start_from_external_repo_uses_consistent_jobs_dir_and_targets_caller_repo(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            fake_home = root / "factory-home"
            fake_home.mkdir()
            # Symlink factory/ into fake_home so fake_home/factory/config.json exists,
            # while fake_home/jobs is a clean isolated global JOBS_DIR.
            (fake_home / "factory").symlink_to(REPO / "factory")

            caller_repo = root / "lofi-animator"
            caller_repo.mkdir()
            subprocess.run(["git", "init", "-b", "main"], cwd=caller_repo, check=True, capture_output=True)

            env = {k: v for k, v in os.environ.items() if k != "FACTORY_JOBS_DIR"}
            env["FACTORY_HOME"] = str(fake_home)

            # Run a small driver in caller_repo that loads factory/bin/run and executes create-task + route
            driver = (
                "import importlib.machinery, importlib.util, json\n"
                "from pathlib import Path\n"
                f"p = Path({str(fake_home / 'factory' / 'bin' / 'run')!r})\n"
                "loader = importlib.machinery.SourceFileLoader('run_mod', str(p))\n"
                "spec = importlib.util.spec_from_loader('run_mod', loader)\n"
                "mod = importlib.util.module_from_spec(spec)\n"
                "loader.exec_module(mod)\n"
                "jid = mod.factory('job', 'create-task', '--title', 'Add beat sync', cwd=mod.CALLER_CWD, stdin='Sync beat').stdout.strip()\n"
                "job = mod.load(jid)\n"
                "intake = mod.JOBS / jid / 'intake.md'\n"
                "intake.write_text('DECISION: ACCEPT\\nCOMPLEXITY: low\\nRISK: low\\nSURFACES: none\\nRESCOPED: no\\n\\n## Summary\\n- ok\\n', encoding='utf-8')\n"
                "mod.factory('route', jid)\n"
                "final = mod.load(jid)\n"
                "print(json.dumps({'jobs_dir': str(mod.JOBS), 'job_id': jid, 'target_repos': final['target_repos'], 'agents': final['agents']}))\n"
            )
            res = subprocess.run(
                ["python3", "-c", driver],
                cwd=caller_repo,
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            out = json.loads(res.stdout.strip())
            self.assertEqual(Path(out["jobs_dir"]).resolve(), (fake_home / "jobs").resolve())
            self.assertTrue((fake_home / "jobs" / out["job_id"] / "job.json").is_file())
            self.assertEqual(len(out["target_repos"]), 1)
            self.assertEqual(Path(out["target_repos"][0]["path"]).resolve(), caller_repo.resolve())
            self.assertEqual(out["agents"], {"reviewers": {"code": "fast"}})


if __name__ == "__main__":
    unittest.main()
