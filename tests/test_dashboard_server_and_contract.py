import json
import subprocess
import tempfile
import unittest
import urllib.error
import urllib.request
from pathlib import Path

from factory.lib.events import drain_job_events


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


if __name__ == "__main__":
    unittest.main()
