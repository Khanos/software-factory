import unittest

from factory.lib.router import RoutingError, resolve_stage


CONFIG = {
    "tiers": {
        "fast": [
            {"provider": "claude", "model": "claude-haiku-5-5"},
            {"provider": "codex", "model": "gpt-5.4-mini"},
            {"provider": "gemini", "model": "gemini-2.5-flash"},
        ],
        "standard": [
            {"provider": "claude", "model": "claude-sonnet-5-5"},
            {"provider": "codex", "model": "gpt-5.4"},
        ],
        "frontier": [
            {"provider": "claude", "model": "claude-opus-5-5"},
            {"provider": "codex", "model": "gpt-5.4"},
        ],
    },
    "stage_routing": {
        "intake": {"tier": "frontier", "effort": "medium"},
        "spec-writer": {
            "low": {"tier": "fast", "effort": "low"},
            "medium": {"tier": "standard", "effort": "medium"},
            "high": {"tier": "frontier", "effort": "high"},
        },
        "builder": {
            "low": {"tier": "fast", "effort": "medium"},
            "medium": {"tier": "standard", "effort": "medium"},
            "high": {"tier": "frontier", "effort": "high"},
        },
        "reviewer-code": {
            "low": {"tier": "fast", "effort": "low"},
            "medium": {"tier": "standard", "effort": "medium"},
            "high": {"tier": "frontier", "effort": "medium"},
        },
        "reviewer-security": {"tier": "frontier", "effort": "high"},
        "approver": {
            "low": {"tier": "standard", "effort": "medium"},
            "medium": {"tier": "frontier", "effort": "medium"},
            "high": {"tier": "frontier", "effort": "high"},
        },
    },
}

ALL_AVAILABLE = {
    "probed_at": 1000.0,
    "providers": {
        "claude": {"available": True, "models": ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"]},
        "codex": {"available": True, "models": ["gpt-5.4", "gpt-5.4-mini"]},
        "gemini": {"available": True, "models": ["gemini-2.5-flash"]},
    },
}


class TestRouter(unittest.TestCase):
    def test_separates_complexity_for_builder_from_risk_for_reviewers(self):
        # Simple 1-line auth fix: complexity=low, risk=high
        builder_plan = resolve_stage(
            CONFIG, ALL_AVAILABLE, "builder", complexity="low", risk="high", round_num=1
        )
        self.assertEqual(builder_plan.tier, "fast")
        self.assertEqual(builder_plan.selected.provider, "claude")
        self.assertEqual(builder_plan.selected.model, "claude-haiku-5-5")
        self.assertEqual(builder_plan.selected.effort, "medium")

        code_rev_plan = resolve_stage(
            CONFIG, ALL_AVAILABLE, "reviewer-code", complexity="low", risk="high", round_num=1
        )
        self.assertEqual(code_rev_plan.tier, "frontier")
        self.assertEqual(code_rev_plan.selected.model, "claude-opus-5-5")

    def test_builder_falls_back_to_risk_when_complexity_missing(self):
        plan = resolve_stage(
            CONFIG, ALL_AVAILABLE, "builder", complexity=None, risk="high", round_num=1
        )
        self.assertEqual(plan.tier, "frontier")
        self.assertEqual(plan.selected.effort, "high")

    def test_profile_fast_and_quality_shift_effort_and_tier(self):
        fast_plan = resolve_stage(
            CONFIG, ALL_AVAILABLE, "reviewer-code", complexity="low", risk="low", profile="fast"
        )
        self.assertEqual(fast_plan.tier, "fast")
        self.assertEqual(fast_plan.effort, "low")

        fast_med = resolve_stage(
            CONFIG, ALL_AVAILABLE, "builder", complexity="medium", risk="medium", profile="fast"
        )
        self.assertEqual(fast_med.tier, "standard")
        self.assertEqual(fast_med.effort, "low")

        quality_plan = resolve_stage(
            CONFIG, ALL_AVAILABLE, "builder", complexity="low", risk="low", profile="quality"
        )
        self.assertEqual(quality_plan.tier, "fast")
        self.assertEqual(quality_plan.effort, "high")

    def test_builder_escalates_effort_then_tier_on_retry_rounds(self):
        r2 = resolve_stage(
            CONFIG, ALL_AVAILABLE, "builder", complexity="low", risk="low", round_num=2
        )
        self.assertTrue(r2.escalated)
        self.assertEqual(r2.tier, "fast")
        self.assertEqual(r2.effort, "high")

        r3 = resolve_stage(
            CONFIG, ALL_AVAILABLE, "builder", complexity="low", risk="low", round_num=3
        )
        self.assertTrue(r3.escalated)
        self.assertEqual(r3.tier, "standard")
        self.assertEqual(r3.effort, "high")

    def test_filters_unavailable_and_circuit_broken_targets(self):
        partial_avail = {
            "probed_at": 1000.0,
            "providers": {
                "claude": {"available": False, "models": []},
                "codex": {"available": True, "models": ["gpt-5.4", "gpt-5.4-mini"]},
                "gemini": {"available": True, "models": ["gemini-2.5-flash"]},
            },
        }
        plan = resolve_stage(
            CONFIG,
            partial_avail,
            "reviewer-code",
            complexity="low",
            risk="low",
            unhealthy={("codex", "gpt-5.4-mini")},
        )
        self.assertEqual(plan.selected.provider, "gemini")
        self.assertEqual(plan.selected.model, "gemini-2.5-flash")

    def test_raises_routing_error_when_no_candidates_available(self):
        none_avail = {"probed_at": 1000.0, "providers": {"claude": {"available": False, "models": []}}}
        with self.assertRaises(RoutingError):
            resolve_stage(CONFIG, none_avail, "intake")


if __name__ == "__main__":
    unittest.main()
