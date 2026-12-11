"""Capability-tier indirection router for Software Factory stages."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

TIER_ORDER = ("fast", "standard", "frontier")
EFFORT_ORDER = ("low", "medium", "high")
COMPLEXITY_ROLES = {"spec-writer", "builder"}


class RoutingError(Exception):
    """Raised when no available execution target can satisfy a stage."""


@dataclass(frozen=True)
class ExecutionTarget:
    provider: str
    model: str
    effort: str
    tier: str

    def as_dict(self) -> dict[str, str]:
        return {
            "provider": self.provider,
            "model": self.model,
            "effort": self.effort,
            "tier": self.tier,
        }


@dataclass(frozen=True)
class RoutingPlan:
    role: str
    signal_name: str
    signal_value: str
    profile: str
    round_num: int
    tier: str
    effort: str
    escalated: bool
    candidates: tuple[ExecutionTarget, ...]

    @property
    def selected(self) -> ExecutionTarget:
        return self.candidates[0]


def _step_up(tier: str, effort: str, steps: int = 1) -> tuple[str, str]:
    t_idx = TIER_ORDER.index(tier)
    e_idx = EFFORT_ORDER.index(effort)
    for _ in range(steps):
        if e_idx < len(EFFORT_ORDER) - 1:
            e_idx += 1
        elif t_idx < len(TIER_ORDER) - 1:
            t_idx += 1
    return TIER_ORDER[t_idx], EFFORT_ORDER[e_idx]


def _step_down(tier: str, effort: str, steps: int = 1) -> tuple[str, str]:
    t_idx = TIER_ORDER.index(tier)
    e_idx = EFFORT_ORDER.index(effort)
    for _ in range(steps):
        if e_idx > 0:
            e_idx -= 1
        elif t_idx > 0:
            t_idx -= 1
    return TIER_ORDER[t_idx], EFFORT_ORDER[e_idx]


def _fallback_tier_order(tier: str) -> list[str]:
    if tier == "fast":
        return ["fast", "standard", "frontier"]
    if tier == "standard":
        return ["standard", "frontier", "fast"]
    return ["frontier", "standard", "fast"]


def _is_available(
    availability: dict[str, Any],
    provider: str,
    model: str,
    unhealthy: set[tuple[str, str]],
) -> bool:
    if (provider, model) in unhealthy:
        return False
    pinfo = availability.get("providers", {}).get(provider)
    if not pinfo or not pinfo.get("available"):
        return False
    return model in set(pinfo.get("models", []))


def resolve_stage(
    config: dict[str, Any],
    availability: dict[str, Any],
    role: str,
    *,
    complexity: str | None = None,
    risk: str | None = None,
    round_num: int = 1,
    profile: str = "balanced",
    unhealthy: set[tuple[str, str]] | None = None,
) -> RoutingPlan:
    """Resolve a stage invocation to an ordered list of available execution targets."""
    if profile not in {"balanced", "fast", "quality"}:
        raise RoutingError(f"unknown routing profile {profile!r}")

    stage_routing = config.get("stage_routing", {})
    if role not in stage_routing:
        raise RoutingError(f"role {role!r} is missing from config.json stage_routing")

    entry = stage_routing[role]
    if "tier" in entry:
        signal_name = "fixed"
        signal_value = "default"
        rule = entry
    else:
        if role in COMPLEXITY_ROLES:
            signal_name = "complexity" if complexity else "risk_fallback"
            signal_value = complexity or risk or "medium"
        else:
            signal_name = "risk"
            signal_value = risk or "medium"
        rule = entry.get(signal_value) or entry.get("medium")
        if not rule:
            raise RoutingError(f"no routing rule for {role!r} at level {signal_value!r}")

    tier = rule["tier"]
    effort = rule["effort"]
    if tier not in TIER_ORDER:
        raise RoutingError(f"unknown capability tier {tier!r}")
    if effort not in EFFORT_ORDER:
        raise RoutingError(f"unknown effort level {effort!r}")

    if profile == "fast":
        tier, effort = _step_down(tier, effort, 1)
    elif profile == "quality":
        tier, effort = _step_up(tier, effort, 1)

    escalated = False
    if role == "builder" and round_num > 1:
        new_tier, new_effort = _step_up(tier, effort, round_num - 1)
        escalated = (new_tier, new_effort) != (tier, effort)
        tier, effort = new_tier, new_effort

    unhealthy_set = unhealthy or set()
    tiers_cfg = config.get("tiers", {})
    seen: set[tuple[str, str]] = set()
    candidates: list[ExecutionTarget] = []

    for override in rule.get("override", []):
        p, m = override["provider"], override["model"]
        eff = override.get("effort", effort)
        if (p, m) not in seen and _is_available(availability, p, m, unhealthy_set):
            seen.add((p, m))
            candidates.append(ExecutionTarget(provider=p, model=m, effort=eff, tier=tier))

    for candidate_tier in _fallback_tier_order(tier):
        for item in tiers_cfg.get(candidate_tier, []):
            p, m = item["provider"], item["model"]
            if (p, m) not in seen and _is_available(availability, p, m, unhealthy_set):
                seen.add((p, m))
                candidates.append(
                    ExecutionTarget(provider=p, model=m, effort=effort, tier=candidate_tier)
                )

    if not candidates:
        raise RoutingError(
            f"no available execution target for {role} (tier={tier}, effort={effort}, profile={profile})"
        )

    return RoutingPlan(
        role=role,
        signal_name=signal_name,
        signal_value=signal_value,
        profile=profile,
        round_num=round_num,
        tier=tier,
        effort=effort,
        escalated=escalated,
        candidates=tuple(candidates),
    )
