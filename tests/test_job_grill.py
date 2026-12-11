import importlib.machinery
import importlib.util
import json
import tempfile
import unittest
from pathlib import Path


REPO = Path(__file__).resolve().parents[1]


def _load_job_mod():
    loader = importlib.machinery.SourceFileLoader("factory_job_grill_test", str(REPO / "factory" / "bin" / "job"))
    spec = importlib.util.spec_from_loader("factory_job_grill_test", loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


DECISIONS_BLOCK = json.dumps(
    {
        "done": False,
        "terms": [{"term": "grill stage", "def": "Pre-spec design interview.", "avoid": ["Q&A"]}],
        "questions": [
            {
                "id": "q1",
                "round": 1,
                "deps": [],
                "durable": True,
                "title": "Pick cache backend",
                "body": "Decide where cache lives.",
                "level": "careful",
                "levelReason": "high stakes, close call",
                "options": [
                    {"k": "A", "text": "File", "ratings": {"ux": "good", "correct": "good", "risk": "good", "cost": "good"}},
                    {"k": "B", "text": "Redis", "ratings": {"ux": "good", "correct": "good", "risk": "mixed", "cost": "poor"}},
                ],
                "rec": {"option": "A", "why": "Zero setup."},
            }
        ],
    }
)


class TestJobGrillAndSync(unittest.TestCase):
    def test_transitions_and_waiting_include_grill(self):
        job_mod = _load_job_mod()
        self.assertIn("grill", job_mod.TRANSITIONS["intake"])
        self.assertEqual(job_mod.TRANSITIONS["grill"], {"spec", "rejected"})
        self.assertIn("merging", job_mod.TRANSITIONS["needs-human"])
        self.assertIn("grill", job_mod.WAITING)

    def test_should_grill_triggers_on_high_risk_complexity_or_label(self):
        job_mod = _load_job_mod()
        self.assertTrue(job_mod.should_grill({"intake": {"risk": "high", "complexity": "low"}}, []))
        self.assertTrue(job_mod.should_grill({"intake": {"risk": "low", "complexity": "high"}}, []))
        self.assertTrue(job_mod.should_grill({"intake": {"risk": "low", "complexity": "low"}}, ["factory:grill"]))
        self.assertFalse(job_mod.should_grill({"intake": {"risk": "medium", "complexity": "medium"}}, ["factory"]))

    def test_sync_populates_grill_json_from_decisions_block(self):
        job_mod = _load_job_mod()
        with tempfile.TemporaryDirectory() as tmp:
            jobs_dir = Path(tmp) / "jobs"
            job_dir = jobs_dir / "001-cache"
            job_dir.mkdir(parents=True)
            (job_dir / "intake.md").write_text(
                "DECISION: NEEDS-INFO\nCOMPLEXITY: high\nRISK: medium\nSURFACES: none\nRESCOPED: no\n\n"
                f"## Summary\n- Need info\n\n## Questions\n1. Pick cache.\n\n```json decisions\n{DECISIONS_BLOCK}\n```\n",
                encoding="utf-8",
            )
            orig_jobs = job_mod.JOBS
            try:
                job_mod.JOBS = jobs_dir
                job = {"id": "001-cache", "issue": 1, "title": "Cache", "round": 0, "stage": "needs-info", "agents": None, "reviews": {}}
                job_mod.sync(job)
                grill_path = job_dir / "grill.json"
                self.assertTrue(grill_path.exists())
                grill_state = json.loads(grill_path.read_text(encoding="utf-8"))
                self.assertEqual(len(grill_state["questions"]), 1)
                self.assertEqual(grill_state["questions"][0]["id"], "q1")
                self.assertEqual(grill_state["questions"][0]["status"], "open")
            finally:
                job_mod.JOBS = orig_jobs

    def test_mirrored_dashboard_answer_counts_as_operator_reply(self):
        job_mod = _load_job_mod()
        orig_op = job_mod.operator
        try:
            job_mod.operator = lambda: "alice"
            issue = {
                "author": {"login": "bob"},
                "comments": [
                    {"author": {"login": "alice"}, "createdAt": "2026-12-11T08:00:00Z", "body": f"{job_mod.MARKER}\n### Factory intake: NEEDS-INFO\n\nQuestion?"},
                    {"author": {"login": "alice"}, "createdAt": "2026-12-11T08:05:00Z", "body": f"{job_mod.ANSWER_MARKER}\nQ1: A"},
                ],
            }
            self.assertTrue(job_mod.replied_since_question(issue))
        finally:
            job_mod.operator = orig_op

    def test_finish_grill_writes_grill_decisions_and_advances_to_spec(self):
        job_mod = _load_job_mod()
        with tempfile.TemporaryDirectory() as tmp:
            jobs_dir = Path(tmp) / "jobs"
            job_dir = jobs_dir / "001-cache"
            job_dir.mkdir(parents=True)
            worktree = Path(tmp) / "wt-001-cache"
            worktree.mkdir()
            grill_state = {
                "terms": [{"term": "grill stage", "def": "Pre-spec design interview.", "avoid": ["Q&A"]}],
                "questions": [
                    {
                        "id": "q1",
                        "round": 1,
                        "durable": True,
                        "title": "Pick cache backend",
                        "status": "answered",
                        "options": [{"k": "A", "text": "File", "ratings": {"ux": "good", "correct": "good", "risk": "good", "cost": "good"}}],
                        "rec": {"option": "A", "why": "Zero setup."},
                        "answer": {"kind": "accept", "option": "A"},
                    }
                ],
            }
            (job_dir / "grill.json").write_text(json.dumps(grill_state), encoding="utf-8")

            posted = []
            orig_jobs = job_mod.JOBS
            orig_comment = job_mod.comment
            orig_label = job_mod.label
            orig_git = job_mod.git
            orig_run = job_mod.run
            try:
                job_mod.JOBS = jobs_dir
                job_mod.comment = lambda kind, num, body: posted.append((kind, num, body))
                job_mod.label = lambda *args, **kwargs: None
                job_mod.git = lambda job, *args, check=True: type("R", (), {"stdout": str(worktree) if "--show-toplevel" in args else job["branch"], "returncode": 0})()
                job_mod.run = lambda *args, **kwargs: type("R", (), {"stdout": "", "returncode": 0})()

                job = {
                    "id": "001-cache",
                    "issue": 7,
                    "title": "Add cache",
                    "pr": None,
                    "branch": "factory/001-cache",
                    "worktree": str(worktree),
                    "stage": "grill",
                    "round": 0,
                    "agents": {"code": "fast"},
                    "intake": {"decision": "ACCEPT", "risk": "high", "complexity": "high", "surfaces": []},
                    "reviews": {},
                }
                updated = job_mod.finish_grill(job, skipped=False)
                self.assertEqual(updated["stage"], "spec")
                decisions_md = (job_dir / "grill-decisions.md").read_text(encoding="utf-8")
                self.assertIn("## Locked decisions", decisions_md)
                self.assertIn("Pick cache backend", decisions_md)
                self.assertEqual(len(posted), 1)
                self.assertEqual(posted[0][0], "issue")
                self.assertIn("Grill decisions", posted[0][2])
            finally:
                job_mod.JOBS = orig_jobs
                job_mod.comment = orig_comment
                job_mod.label = orig_label
                job_mod.git = orig_git
                job_mod.run = orig_run


if __name__ == "__main__":
    unittest.main()
