"""Append-only routing.jsonl logging, cost estimation, and job.json summary helpers."""

from __future__ import annotations

from datetime import datetime, timezone
import fcntl
import json
from pathlib import Path
from typing import Any


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def estimate_cost_usd(
    config: dict[str, Any],
    model: str,
    usage: dict[str, int] | None,
) -> float | None:
    if not usage:
        return None
    prices = dict(config.get("prices_usd_per_mtok", {}))
    prices.update(config.get("codex", {}).get("prices_usd_per_mtok", {}))
    price = prices.get(model)
    if not price:
        return None
    inp = int(usage.get("input_tokens", 0) or 0)
    out = int(usage.get("output_tokens", 0) or 0)
    cache_read = int(usage.get("cache_read_tokens", 0) or 0)
    cache_write = int(usage.get("cache_write_tokens", 0) or 0)
    write_rate = float(price.get("cache_write", price.get("cache_write_5m", price.get("input", 0.0))))
    read_rate = float(price.get("cache_read", price.get("input", 0.0)))
    total = (
        inp * float(price["input"])
        + out * float(price["output"])
        + cache_read * read_rate
        + cache_write * write_rate
    ) / 1e6
    return round(total, 6)


def append_routing_event(job_dir: Path, event: dict[str, Any]) -> None:
    """Atomically append one JSONL event to factory/jobs/<id>/routing.jsonl."""
    record = {"at": utc_now_iso(), **event}
    path = job_dir / "routing.jsonl"
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", encoding="utf-8") as fh:
        fcntl.flock(fh, fcntl.LOCK_EX)
        try:
            fh.write(json.dumps(record, separators=(",", ":")) + "\n")
            fh.flush()
        finally:
            fcntl.flock(fh, fcntl.LOCK_UN)


def read_routing_events(job_dir: Path) -> list[dict[str, Any]]:
    path = job_dir / "routing.jsonl"
    if not path.is_file():
        return []
    events: list[dict[str, Any]] = []
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
            if isinstance(obj, dict):
                events.append(obj)
        except json.JSONDecodeError:
            continue
    return events


def summarize_routing(events: list[dict[str, Any]]) -> dict[str, Any]:
    """Build a compact per-role routing summary suitable for job.json."""
    by_role: dict[str, dict[str, Any]] = {}
    fallbacks = 0
    for ev in events:
        role = ev.get("role")
        if not role:
            continue
        if ev.get("action") == "fallback":
            fallbacks += 1
        prev = by_role.get(role, {"attempts": 0, "fallbacks": 0})
        by_role[role] = {
            "provider": ev.get("provider"),
            "model": ev.get("model"),
            "effort": ev.get("effort"),
            "effort_applied": ev.get("effort_applied"),
            "tier": ev.get("tier"),
            "status": ev.get("status"),
            "error_class": ev.get("error_class"),
            "round": ev.get("round"),
            "attempts": prev["attempts"] + 1,
            "fallbacks": prev["fallbacks"] + (1 if ev.get("action") == "fallback" else 0),
        }
    return {
        "stages": by_role,
        "total_attempts": len(events),
        "total_fallbacks": fallbacks,
    }
