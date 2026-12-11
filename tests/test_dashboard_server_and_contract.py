import json
import subprocess
import tempfile
import unittest
import urllib.error
import urllib.request
from pathlib import Path

from factory.lib.events import drain_global_requests, drain_job_events


REPO = Path(__file__).resolve().parents[1]
DASHBOARD_BIN = REPO / "factory" / "bin" / "dashboard"


class TestDashboardServerAndContract(unittest.TestCase):
    def _start_server(self, jobs_dir: Path, extra_args: list[str] | None = None):
        cmd = ["node", str(DASHBOARD_BIN), "--jobs-dir", str(jobs_dir), "--port", "0", *(extra_args or [])]
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        line = proc.stdout.readline().strip()
        if not line:
            err = proc.stderr.read()
            proc.kill()
            raise RuntimeError(f"dashboard server failed to start: {err}")
        ready = json.loads(line)
        return proc, ready

    def _http_json(self, url: str, method: str = "GET", body: dict | None = None):
        data = json.dumps(body).encode("utf-8") if body is not None else None
        headers = {"Content-Type": "application/json"} if data is not None else {}
        req = urllib.request.Request(url, data=data, headers=headers, method=method)
        with urllib.request.urlopen(req, timeout=5) as resp:
            return resp.status, dict(resp.headers), json.loads(resp.read().decode("utf-8"))

    def test_dashboard_serves_jobs_visual_csp_blocks_traversal_and_cross_runtime_contract(self):
        with tempfile.TemporaryDirectory() as tmp:
            jobs_dir = Path(tmp) / "jobs"
            job_dir = jobs_dir / "001-demo"
            job_dir.mkdir(parents=True)
            (job_dir / "job.json").write_text(
                json.dumps({"id": "001-demo", "issue": 1, "title": "Demo", "stage": "grill", "round": 0, "events_handled": 0}),
                encoding="utf-8",
            )
            (job_dir / "grill.json").write_text(
                json.dumps(
                    {
                        "agent": {"status": "waiting", "handled": 0},
                        "terms": [],
                        "visual": {"kind": "prototype", "version": 1, "stale": False, "drawing": None, "queued": [], "thread": []},
                        "questions": [
                            {
                                "id": "q1",
                                "round": 1,
                                "status": "open",
                                "title": "Choose layout",
                                "options": [{"k": "A", "text": "Tabs"}],
                                "rec": {"option": "A", "why": "Compact."},
                                "thread": [],
                            }
                        ],
                        "superseded": [],
                    }
                ),
                encoding="utf-8",
            )
            (job_dir / "visual.html").write_text("<!doctype html><html><body>Demo</body></html>\n", encoding="utf-8")
            (job_dir / "intake.md").write_text("DECISION: ACCEPT\n\n## Summary\n- ok\n", encoding="utf-8")

            proc, ready = self._start_server(jobs_dir)
            try:
                base = ready["url"].rstrip("/")

                # 1. GET /api/jobs
                status, _, jobs = self._http_json(f"{base}/api/jobs")
                self.assertEqual(status, 200)
                self.assertEqual(len(jobs), 1)
                self.assertEqual(jobs[0]["id"], "001-demo")

                # 2. GET /api/jobs/001-demo/visual has strict CSP
                with urllib.request.urlopen(f"{base}/api/jobs/001-demo/visual", timeout=5) as resp:
                    self.assertEqual(resp.status, 200)
                    csp = resp.headers.get("Content-Security-Policy", "")
                    self.assertIn("default-src 'none'", csp)
                    self.assertIn("Demo", resp.read().decode("utf-8"))

                # 3. Path traversal rejected
                with self.assertRaises(urllib.error.HTTPError) as ctx:
                    urllib.request.urlopen(f"{base}/api/jobs/001-demo/report/..%2F..%2Fetc%2Fpasswd", timeout=5)
                self.assertIn(ctx.exception.code, (400, 403, 404))
                ctx.exception.close()

                # 4. Cross-runtime contract: Node POST -> events.jsonl -> Python drainer -> Node GET
                status, _, posted = self._http_json(
                    f"{base}/api/jobs/001-demo/events",
                    method="POST",
                    body={"actions": [{"q": "q1", "type": "answer", "kind": "accept", "option": "A"}]},
                )
                self.assertEqual(status, 200)
                self.assertEqual(posted["seq"], 1)

                job = json.loads((job_dir / "job.json").read_text(encoding="utf-8"))
                drain_job_events(
                    job,
                    job_dir,
                    run_role_fn=lambda *a, **kw: '# Grill\n\n## Summary\n- Done\n\n```json decisions\n{"done": true, "questions": []}\n```\n',
                    job_cmd_fn=lambda *a, **kw: "",
                )

                status, _, grill = self._http_json(f"{base}/api/jobs/001-demo/grill")
                self.assertEqual(status, 200)
                self.assertEqual(grill["agent"]["handled"], 1)
                self.assertEqual(grill["questions"][0]["status"], "answered")
                self.assertTrue(grill["visual"]["stale"])
            finally:
                proc.terminate()
                proc.wait(timeout=5)
                if proc.stdout:
                    proc.stdout.close()
                if proc.stderr:
                    proc.stderr.close()

    def test_lan_mode_enforces_token(self):
        with tempfile.TemporaryDirectory() as tmp:
            jobs_dir = Path(tmp) / "jobs"
            jobs_dir.mkdir(parents=True)
            proc, ready = self._start_server(jobs_dir, extra_args=["--lan"])
            try:
                self.assertIn("token", ready)
                base = ready["url"].rstrip("/")
                with self.assertRaises(urllib.error.HTTPError) as ctx:
                    urllib.request.urlopen(f"{base}/api/jobs?t=wrong", timeout=5)
                self.assertEqual(ctx.exception.code, 403)
                ctx.exception.close()
                status, _, jobs = self._http_json(f"{base}/api/jobs?t={ready['token']}")
                self.assertEqual(status, 200)
                self.assertEqual(jobs, [])
            finally:
                proc.terminate()
                proc.wait(timeout=5)
                if proc.stdout:
                    proc.stdout.close()
                if proc.stderr:
                    proc.stderr.close()

    def test_start_grill_and_sync_endpoints_and_ui_tabs(self):
        with tempfile.TemporaryDirectory() as tmp:
            jobs_dir = Path(tmp) / "jobs"
            jobs_dir.mkdir(parents=True)
            proc, ready = self._start_server(jobs_dir)
            try:
                base = ready["url"].rstrip("/")

                # 1. GET / serves the 2-tab Grill-First dashboard
                with urllib.request.urlopen(f"{base}/", timeout=5) as resp:
                    html = resp.read().decode("utf-8")
                    self.assertEqual(resp.status, 200)
                    self.assertIn("Deliberación", html)
                    self.assertIn("Monitorización", html)
                    self.assertIn("+ Iniciar Grill", html)
                    self.assertIn('sandbox="allow-scripts"', html)

                # 2. POST /api/jobs/start rejects empty title
                with self.assertRaises(urllib.error.HTTPError) as ctx:
                    self._http_json(f"{base}/api/jobs/start", method="POST", body={"title": "   "})
                self.assertEqual(ctx.exception.code, 400)
                ctx.exception.close()

                # 3. POST /api/jobs/start queues a start request with factory:grill
                status, _, started = self._http_json(
                    f"{base}/api/jobs/start",
                    method="POST",
                    body={"title": "Add OAuth login", "body": "Support GitHub OAuth"},
                )
                self.assertEqual(status, 200)
                self.assertEqual(started["seq"], 1)
                self.assertIn("factory:grill", started["labels"])

                # 4. POST /api/sync queues an on-demand sync request
                status, _, synced = self._http_json(f"{base}/api/sync", method="POST", body={})
                self.assertEqual(status, 200)
                self.assertEqual(synced["seq"], 2)

                # 5. Cross-runtime contract: Python drain_global_requests processes both
                created_issues = []
                res = drain_global_requests(
                    jobs_dir,
                    create_issue_fn=lambda title, body, labels: created_issues.append((title, body, labels)),
                )
                self.assertTrue(res["sync_requested"])
                self.assertEqual(res["handled"], 2)
                self.assertEqual(len(created_issues), 1)
                self.assertEqual(created_issues[0][0], "Add OAuth login")
                self.assertIn("factory:grill", created_issues[0][2])

                # Second drain is a no-op
                res2 = drain_global_requests(jobs_dir, create_issue_fn=lambda *a: None)
                self.assertFalse(res2["sync_requested"])
            finally:
                proc.terminate()
                proc.wait(timeout=5)
                if proc.stdout:
                    proc.stdout.close()
                if proc.stderr:
                    proc.stderr.close()

    def test_drafts_persistence_and_listener_heartbeat(self):
        with tempfile.TemporaryDirectory() as tmp:
            jobs_dir = Path(tmp) / "jobs"
            job_dir = jobs_dir / "001-drafts"
            job_dir.mkdir(parents=True)
            (job_dir / "job.json").write_text(
                json.dumps({"id": "001-drafts", "title": "Drafts", "stage": "grill", "round": 0}),
                encoding="utf-8",
            )
            proc, ready = self._start_server(jobs_dir)
            try:
                base = ready["url"].rstrip("/")
                # Without heartbeat file, listener_active is False
                _, _, g1 = self._http_json(f"{base}/api/jobs/001-drafts/grill")
                self.assertFalse(g1["listener_active"])

                # With fresh heartbeat file, listener_active is True
                (jobs_dir / ".watch-heartbeat").write_text("1", encoding="utf-8")
                _, _, g2 = self._http_json(f"{base}/api/jobs/001-drafts/grill")
                self.assertTrue(g2["listener_active"])

                # PUT /api/jobs/001-drafts/drafts persists across GET reloads
                payload = {"answers": {"q1": {"kind": "option", "option": "A"}}, "freeText": {"q2": "custom"}, "threads": {"q1": "why?"}, "visualFeedback": "wider"}
                status, _, res = self._http_json(f"{base}/api/jobs/001-drafts/drafts", method="PUT", body=payload)
                self.assertEqual(status, 200)
                self.assertTrue(res["ok"])
                _, _, loaded = self._http_json(f"{base}/api/jobs/001-drafts/drafts")
                self.assertEqual(loaded, payload)
            finally:
                proc.terminate()
                proc.wait(timeout=5)
                if proc.stdout:
                    proc.stdout.close()
                if proc.stderr:
                    proc.stderr.close()


if __name__ == "__main__":
    unittest.main()
