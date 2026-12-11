import json
import tempfile
import unittest
from pathlib import Path

from factory.lib.events import drain_job_events


class TestEventsDrainer(unittest.TestCase):
    def _write_events(self, job_dir: Path, events: list[dict]):
        lines = [json.dumps(e) for e in events]
        (job_dir / "events.jsonl").write_text("\n".join(lines) + "\n", encoding="utf-8")

    def test_drain_grill_answer_marks_visual_stale_and_runs_next_round(self):
        with tempfile.TemporaryDirectory() as tmp:
            job_dir = Path(tmp) / "001-cache"
            job_dir.mkdir()
            grill_state = {
                "agent": {"status": "waiting", "handled": 0},
                "terms": [],
                "visual": {"kind": "diagram", "version": 1, "stale": False, "drawing": None, "queued": [], "thread": []},
                "questions": [
                    {
                        "id": "q1",
                        "round": 1,
                        "status": "open",
                        "title": "Pick cache",
                        "options": [{"k": "A", "text": "File"}],
                        "rec": {"option": "A", "why": "Simple."},
                        "thread": [],
                    }
                ],
                "superseded": [],
            }
            (job_dir / "grill.json").write_text(json.dumps(grill_state), encoding="utf-8")
            self._write_events(
                job_dir,
                [
                    {
                        "type": "send",
                        "seq": 1,
                        "at": "2026-12-11T10:00:00Z",
                        "actions": [{"q": "q1", "type": "answer", "kind": "accept", "option": "A"}],
                    }
                ],
            )
            roles_called = []

            def fake_run_role(role, output_file, extra_context=None):
                roles_called.append(role)
                return '# Grill round 2\n\n## Summary\n- Done\n\n```json decisions\n{"done": true, "questions": []}\n```\n'

            job = {"id": "001-cache", "stage": "grill", "events_handled": 0}
            result = drain_job_events(job, job_dir, run_role_fn=fake_run_role, job_cmd_fn=lambda *a, **kw: "")

            self.assertEqual(result["events_handled"], 1)
            self.assertEqual(roles_called, ["grill"])
            updated = json.loads((job_dir / "grill.json").read_text(encoding="utf-8"))
            self.assertEqual(updated["questions"][0]["status"], "answered")
            self.assertTrue(updated["visual"]["stale"])
            self.assertTrue(updated["done"])
            self.assertEqual(updated["agent"]["handled"], 1)

    def test_drain_marks_stale_event_superseded_when_job_already_merged(self):
        with tempfile.TemporaryDirectory() as tmp:
            job_dir = Path(tmp) / "002-done"
            job_dir.mkdir()
            self._write_events(
                job_dir,
                [
                    {
                        "type": "send",
                        "seq": 1,
                        "at": "2026-12-11T10:00:00Z",
                        "actions": [{"type": "feedback", "text": "Please rename variable"}],
                    }
                ],
            )
            cmd_calls = []
            job = {"id": "002-done", "stage": "merged", "events_handled": 0}
            result = drain_job_events(
                job,
                job_dir,
                run_role_fn=lambda *a, **kw: "",
                job_cmd_fn=lambda *a, **kw: cmd_calls.append(a),
            )
            self.assertEqual(result["events_handled"], 1)
            self.assertEqual(cmd_calls, [])
            grill_state = json.loads((job_dir / "grill.json").read_text(encoding="utf-8"))
            self.assertEqual(len(grill_state["superseded"]), 1)
            self.assertEqual(grill_state["superseded"][0]["seq"], 1)

    def test_visual_feedback_queues_when_draw_is_in_flight(self):
        with tempfile.TemporaryDirectory() as tmp:
            job_dir = Path(tmp) / "003-vis"
            job_dir.mkdir()
            grill_state = {
                "agent": {"status": "waiting", "handled": 0},
                "terms": [],
                "questions": [],
                "visual": {
                    "kind": "prototype",
                    "version": 1,
                    "stale": False,
                    "drawing": {"seq": 1, "since": "2026-12-11T10:00:00Z"},
                    "queued": [],
                    "thread": [],
                },
                "superseded": [],
            }
            (job_dir / "grill.json").write_text(json.dumps(grill_state), encoding="utf-8")
            self._write_events(
                job_dir,
                [
                    {
                        "type": "send",
                        "seq": 2,
                        "at": "2026-12-11T10:01:00Z",
                        "actions": [{"type": "visual-feedback", "text": "Make sidebar collapsible"}],
                    }
                ],
            )
            roles_called = []
            job = {"id": "003-vis", "stage": "grill", "events_handled": 1}
            drain_job_events(
                job,
                job_dir,
                run_role_fn=lambda role, *a, **kw: roles_called.append(role) or "",
                job_cmd_fn=lambda *a, **kw: "",
            )
            self.assertEqual(roles_called, [])
            updated = json.loads((job_dir / "grill.json").read_text(encoding="utf-8"))
            self.assertEqual(updated["visual"]["queued"], ["Make sidebar collapsible"])

    def test_explore_and_thread_run_fast_role_without_advancing_stage(self):
        with tempfile.TemporaryDirectory() as tmp:
            job_dir = Path(tmp) / "004-esc"
            job_dir.mkdir()
            grill_state = {
                "agent": {"status": "waiting", "handled": 0},
                "terms": [],
                "visual": None,
                "questions": [
                    {
                        "id": "q1",
                        "round": 1,
                        "status": "open",
                        "title": "Auth flow",
                        "options": [{"k": "A", "text": "JWT"}],
                        "rec": {"option": "A", "why": "Stateless."},
                        "thread": [],
                    }
                ],
                "superseded": [],
            }
            (job_dir / "grill.json").write_text(json.dumps(grill_state), encoding="utf-8")
            self._write_events(
                job_dir,
                [
                    {
                        "type": "send",
                        "seq": 1,
                        "at": "2026-12-11T10:02:00Z",
                        "actions": [
                            {"q": "q1", "type": "explore"},
                            {"q": "q1", "type": "thread", "text": "Why not sessions?"},
                        ],
                    }
                ],
            )
            calls = []

            def fake_run_role(role, output_file, extra_context=None):
                calls.append((role, extra_context))
                if extra_context and extra_context.get("mode") == "explore":
                    return '# Explore\n\n## Summary\n- Pros/cons\n\n```json explore\n{"q": "q1", "mode": "explore", "rows": [{"option": "A", "pros": ["stateless"], "cons": ["revocation"]}]}\n```\n'
                return '# Thread\n\n## Summary\n- Replied\n\n```json explore\n{"q": "q1", "mode": "thread", "reply": "Sessions need shared store."}\n```\n'

            cmd_calls = []
            job = {"id": "004-esc", "stage": "needs-human", "events_handled": 0}
            drain_job_events(job, job_dir, run_role_fn=fake_run_role, job_cmd_fn=lambda *a, **kw: cmd_calls.append(a))

            self.assertEqual(cmd_calls, [])
            self.assertEqual([c[0] for c in calls], ["explore", "explore"])
            updated = json.loads((job_dir / "grill.json").read_text(encoding="utf-8"))
            q1 = updated["questions"][0]
            self.assertEqual(q1["explore"]["rows"][0]["option"], "A")
            self.assertEqual(len(q1["thread"]), 2)
            self.assertEqual(q1["thread"][1]["text"], "Sessions need shared store.")

    def test_needs_human_card_answer_routes_to_feedback(self):
        with tempfile.TemporaryDirectory() as tmp:
            job_dir = Path(tmp) / "005-nh"
            job_dir.mkdir()
            grill_state = {
                "agent": {"status": "waiting", "handled": 0},
                "terms": [],
                "visual": None,
                "questions": [
                    {
                        "id": "q1",
                        "round": 1,
                        "status": "open",
                        "title": "Keep legacy route?",
                        "options": [{"k": "A", "text": "Yes"}, {"k": "B", "text": "Drop it"}],
                        "rec": {"option": "A", "why": "Safe."},
                        "thread": [],
                    }
                ],
                "superseded": [],
            }
            (job_dir / "grill.json").write_text(json.dumps(grill_state), encoding="utf-8")
            self._write_events(
                job_dir,
                [
                    {
                        "type": "send",
                        "seq": 1,
                        "at": "2026-12-11T10:05:00Z",
                        "actions": [{"q": "q1", "type": "answer", "kind": "option", "option": "B"}],
                    }
                ],
            )
            cmd_calls = []
            job = {"id": "005-nh", "stage": "needs-human", "events_handled": 0}
            drain_job_events(
                job,
                job_dir,
                run_role_fn=lambda *a, **kw: "",
                job_cmd_fn=lambda *a, **kw: cmd_calls.append((a, kw)),
            )
            self.assertEqual(len(cmd_calls), 1)
            self.assertEqual(cmd_calls[0][0], ("feedback", "005-nh"))
            self.assertIn("Q1", cmd_calls[0][1]["stdin"])


if __name__ == "__main__":
    unittest.main()
