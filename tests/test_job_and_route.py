import importlib.machinery
import importlib.util
import json
import tempfile
import unittest
from pathlib import Path


def _load_script(name: str, path: Path):
    loader = importlib.machinery.SourceFileLoader(name, str(path))
    spec = importlib.util.spec_from_loader(name, loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


REPO = Path(__file__).resolve().parents[1]


class TestJobSyncAndSummary(unittest.TestCase):
    def test_sync_parses_complexity_and_falls_back_to_risk_for_legacy_intake(self):
        job_mod = _load_script("factory_job_mod", REPO / "factory" / "bin" / "job")
        with tempfile.TemporaryDirectory() as tmp:
            jobs_dir = Path(tmp) / "jobs"
            job_dir = jobs_dir / "001-new"
            job_dir.mkdir(parents=True)
            (job_dir / "intake.md").write_text(
                "DECISION: ACCEPT\nCOMPLEXITY: low\nRISK: high\nSURFACES: security\nRESCOPED: no\n\n## Summary\n- ok\n",
                encoding="utf-8",
            )
            legacy_dir = jobs_dir / "002-old"
            legacy_dir.mkdir(parents=True)
            (legacy_dir / "intake.md").write_text(
                "DECISION: ACCEPT\nRISK: medium\nSURFACES: none\nRESCOPED: no\n\n## Summary\n- ok\n",
                encoding="utf-8",
            )

            orig_jobs = job_mod.JOBS
            try:
                job_mod.JOBS = jobs_dir
                j1 = job_mod.sync({"id": "001-new", "round": 0, "stage": "intake", "agents": None, "reviews": {}})
                self.assertEqual(j1["intake"]["complexity"], "low")
                self.assertEqual(j1["intake"]["risk"], "high")
                self.assertEqual(j1["intake"]["surfaces"], ["security"])

                j2 = job_mod.sync({"id": "002-old", "round": 0, "stage": "intake", "agents": None, "reviews": {}})
                self.assertEqual(j2["intake"]["complexity"], "medium")
                self.assertEqual(j2["intake"]["risk"], "medium")
            finally:
                job_mod.JOBS = orig_jobs

    def test_sync_aggregates_routing_jsonl_summary_and_cost(self):
        job_mod = _load_script("factory_job_mod2", REPO / "factory" / "bin" / "job")
        with tempfile.TemporaryDirectory() as tmp:
            jobs_dir = Path(tmp) / "jobs"
            job_dir = jobs_dir / "003-routed"
            job_dir.mkdir(parents=True)
            events = [
                {
                    "at": "2026-12-11T08:00:00Z",
                    "role": "intake",
                    "round": 0,
                    "provider": "claude",
                    "model": "claude-opus-5-5",
                    "effort": "medium",
                    "effort_applied": "medium",
                    "tier": "frontier",
                    "status": "error",
                    "error_class": "provider_rate_limit",
                    "action": "fallback",
                    "cost_usd": 0.0,
                },
                {
                    "at": "2026-12-11T08:00:05Z",
                    "role": "intake",
                    "round": 0,
                    "provider": "codex",
                    "model": "gpt-5.4",
                    "effort": "medium",
                    "effort_applied": "medium",
                    "tier": "frontier",
                    "status": "ok",
                    "action": "completed",
                    "cost_usd": 0.12,
                },
            ]
            (job_dir / "routing.jsonl").write_text(
                "\n".join(json.dumps(e) for e in events) + "\n", encoding="utf-8"
            )

            orig_jobs = job_mod.JOBS
            try:
                job_mod.JOBS = jobs_dir
                j = job_mod.sync({"id": "003-routed", "round": 0, "stage": "intake", "agents": None, "reviews": {}})
                self.assertAlmostEqual(j["cost_usd"], 0.12, places=2)
                self.assertEqual(j["routing"]["total_attempts"], 2)
                self.assertEqual(j["routing"]["total_fallbacks"], 1)
                self.assertEqual(j["routing"]["stages"]["intake"]["provider"], "codex")
                self.assertEqual(j["routing"]["stages"]["intake"]["model"], "gpt-5.4")
            finally:
                job_mod.JOBS = orig_jobs

    def test_sync_reads_legacy_codex_usage_using_top_level_prices(self):
        job_mod = _load_script("factory_job_mod3", REPO / "factory" / "bin" / "job")
        with tempfile.TemporaryDirectory() as tmp:
            jobs_dir = Path(tmp) / "jobs"
            job_dir = jobs_dir / "004-legacy-codex"
            usage_dir = job_dir / "codex-usage"
            usage_dir.mkdir(parents=True)
            (usage_dir / "a.json").write_text(
                json.dumps({
                    "runtime": "codex",
                    "role": "builder",
                    "model": "gpt-5.4",
                    "usage": {"input_tokens": 100000, "cached_input_tokens": 0, "output_tokens": 10000},
                }),
                encoding="utf-8",
            )
            orig_jobs = job_mod.JOBS
            try:
                job_mod.JOBS = jobs_dir
                j = job_mod.sync({"id": "004-legacy-codex", "round": 1, "stage": "build", "agents": None, "reviews": {}})
                # 100k * $2.5/M + 10k * $10/M = $0.25 + $0.10 = $0.35
                self.assertAlmostEqual(j["cost_usd"], 0.35, places=2)
            finally:
                job_mod.JOBS = orig_jobs


if __name__ == "__main__":
    unittest.main()
