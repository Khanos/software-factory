import json
import tempfile
import unittest
from pathlib import Path

from factory.lib.decisions import extract_decisions_block, strip_decisions_block
from factory.lib.orchestrator import FactoryError, execute_stage, validate_report


REPO = Path(__file__).resolve().parents[1]
CONFIG = json.loads((REPO / "factory" / "config.json").read_text(encoding="utf-8"))


VALID_DECISIONS_JSON = json.dumps(
    {
        "done": False,
        "terms": [{"term": "grill stage", "def": "Interactive pre-spec interview.", "avoid": ["Q&A"]}],
        "questions": [
            {
                "id": "q1",
                "round": 1,
                "deps": [],
                "durable": True,
                "title": "Pick storage format",
                "body": "Choose how state is stored.",
                "level": "careful",
                "levelReason": "high stakes, close call",
                "options": [
                    {
                        "k": "A",
                        "text": "JSON file",
                        "ratings": {"ux": "good", "correct": "good", "risk": "good", "cost": "good"},
                    },
                    {
                        "k": "B",
                        "text": "SQLite",
                        "ratings": {"ux": "mixed", "correct": "good", "risk": "mixed", "cost": "good"},
                    },
                ],
                "rec": {"option": "A", "why": "Simple and inspectable."},
            }
        ],
    }
)


class TestDecisionsValidationAndPreWorktree(unittest.TestCase):
    def test_validate_report_accepts_valid_grill_decisions_block_and_strips_it(self):
        report = (
            "# Grill round 1\n\n"
            "## Summary\n- Asked q1\n\n"
            "## Notes\nKeep it simple.\n\n"
            f"```json decisions\n{VALID_DECISIONS_JSON}\n```\n"
        )
        validated = validate_report("grill", report, CONFIG)
        parsed = extract_decisions_block(validated)
        self.assertIsNotNone(parsed)
        self.assertEqual(parsed["questions"][0]["id"], "q1")
        stripped = strip_decisions_block(validated)
        self.assertNotIn("```json decisions", stripped)
        self.assertIn("Keep it simple.", stripped)

    def test_validate_report_rejects_malformed_or_invalid_decisions_block(self):
        bad_json = (
            "DECISION: NEEDS-INFO\nCOMPLEXITY: medium\nRISK: medium\nSURFACES: none\nRESCOPED: no\n\n"
            "## Summary\n- Need info\n\n"
            "```json decisions\n{not-json}\n```\n"
        )
        with self.assertRaises(FactoryError):
            validate_report("intake", bad_json, CONFIG)

        yours_with_ratings = json.dumps(
            {
                "questions": [
                    {
                        "id": "q1",
                        "title": "Name?",
                        "body": "Pick a name.",
                        "level": "yours",
                        "levelReason": "pure preference",
                        "options": [{"k": "A", "text": "Foo", "ratings": {"ux": "good"}}],
                        "rec": {"option": "A", "why": "Short."},
                    }
                ]
            }
        )
        bad_yours = f"# Grill round 1\n\n## Summary\n- ok\n\n```json decisions\n{yours_with_ratings}\n```\n"
        with self.assertRaises(FactoryError):
            validate_report("grill", bad_yours, CONFIG)

    def test_validate_report_supports_visualizer_and_explore_roles(self):
        vis_report = "# Visual v1\n\n## Summary\n- Prototype\n\n```html visual\n<!doctype html><html></html>\n```\n"
        self.assertIn("<!doctype html>", validate_report("visualizer", vis_report, CONFIG))

        with self.assertRaises(FactoryError):
            validate_report("visualizer", "# Visual v1\n\n## Summary\n- Missing html block\n", CONFIG)

        exp_report = (
            "# Explore\n\n## Summary\n- Analyzed q1\n\n"
            '```json explore\n{"q": "q1", "mode": "explore", "rows": [{"option": "A", "pros": ["fast"], "cons": ["none"]}]}\n```\n'
        )
        self.assertIn('"mode": "explore"', validate_report("explore", exp_report, CONFIG))

    def test_execute_stage_falls_back_to_repo_when_worktree_is_none(self):
        availability = {
            "providers": {
                "claude": {"available": True, "source": "cli", "models": ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"]},
            }
        }
        seen_cwds = []

        def fake_exec(invocation, _prompt):
            seen_cwds.append(invocation.cwd)
            out = (
                "# Grill round 1\n\n## Summary\n- Asked q1\n\n"
                f"```json decisions\n{VALID_DECISIONS_JSON}\n```\n"
            )
            return 0, json.dumps({"result": out, "total_cost_usd": 0.01}), ""

        with tempfile.TemporaryDirectory() as tmp:
            job_dir = Path(tmp) / "001-test"
            job_dir.mkdir(parents=True)
            job = {
                "id": "001-test",
                "issue": 1,
                "pr": None,
                "branch": "factory/001-test",
                "worktree": None,
                "round": 0,
                "intake": {"complexity": "high", "risk": "high", "surfaces": ["ui"]},
            }
            report, target = execute_stage(
                repo=REPO,
                config=CONFIG,
                availability=availability,
                job=job,
                job_dir=job_dir,
                role="grill",
                output_file="grill.md",
                exec_fn=fake_exec,
            )
            self.assertIn("```json decisions", report)
            self.assertEqual(target.tier, "frontier")
            self.assertEqual(seen_cwds, [REPO])

    def test_shared_schema_and_skill_symlink(self):
        schema_path = REPO / "factory" / "schema.json"
        self.assertTrue(schema_path.is_file())
        schema = json.loads(schema_path.read_text(encoding="utf-8"))
        defs = schema.get("$defs") or {}
        for key in ("job", "grill", "eventLine", "requestLine", "decisionCard"):
            self.assertIn(key, defs)

        claude_skill = REPO / ".claude" / "skills" / "factory" / "SKILL.md"
        agent_skill = REPO / ".agents" / "skills" / "factory" / "SKILL.md"
        self.assertTrue(claude_skill.is_symlink())
        self.assertEqual(claude_skill.resolve(), agent_skill.resolve())


if __name__ == "__main__":
    unittest.main()
