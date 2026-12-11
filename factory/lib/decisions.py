"""Structured decision card parsing, validation, stripping, and Markdown rendering."""

from __future__ import annotations

import json
import re
from typing import Any


DEFAULT_AXES = [
    {"key": "ux", "name": "User experience"},
    {"key": "correct", "name": "Technical correctness"},
    {"key": "risk", "name": "Risk"},
    {"key": "cost", "name": "Cost"},
]
VALID_LEVELS = {"skim", "check", "careful", "yours"}
VALID_RATINGS = {"good", "mixed", "poor", "na"}

_DECISIONS_FENCE_RE = re.compile(
    r"(?:^|\n)```json[ \t]+decisions[ \t]*\n(.*?)\n```[ \t]*(?=\n|$)",
    re.DOTALL,
)
_VISUAL_FENCE_RE = re.compile(
    r"(?:^|\n)```html[ \t]+visual[ \t]*\n(.*?)\n```[ \t]*(?=\n|$)",
    re.DOTALL,
)
_EXPLORE_FENCE_RE = re.compile(
    r"(?:^|\n)```json[ \t]+explore[ \t]*\n(.*?)\n```[ \t]*(?=\n|$)",
    re.DOTALL,
)


class DecisionSchemaError(ValueError):
    """Raised when a fenced decisions/explore/visual block is malformed."""


def extract_decisions_block(markdown: str) -> dict[str, Any] | None:
    """Parse and validate a fenced ```json decisions block, or return None if absent."""
    match = _DECISIONS_FENCE_RE.search(markdown)
    if not match:
        return None
    raw = match.group(1).strip()
    try:
        payload = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise DecisionSchemaError(f"invalid decisions JSON: {exc}") from exc
    return validate_decisions_payload(payload)


def validate_decisions_payload(payload: Any) -> dict[str, Any]:
    """Validate structured decision cards payload."""
    if not isinstance(payload, dict):
        raise DecisionSchemaError("decisions block must be a JSON object")

    axes = payload.get("axes")
    if axes is not None:
        if not isinstance(axes, list) or not axes:
            raise DecisionSchemaError("axes must be a non-empty list")
        axis_keys: set[str] = set()
        for axis in axes:
            if not isinstance(axis, dict):
                raise DecisionSchemaError("each axis must be an object")
            key = axis.get("key")
            name = axis.get("name")
            if not isinstance(key, str) or not key.strip() or not isinstance(name, str) or not name.strip():
                raise DecisionSchemaError("each axis requires non-blank key and name")
            if key in axis_keys:
                raise DecisionSchemaError(f"duplicate axis key: {key}")
            axis_keys.add(key)
    else:
        axis_keys = {a["key"] for a in DEFAULT_AXES}

    terms = payload.get("terms")
    if terms is not None:
        if not isinstance(terms, list):
            raise DecisionSchemaError("terms must be a list")
        for term in terms:
            if not isinstance(term, dict) or not isinstance(term.get("term"), str) or not isinstance(term.get("def"), str):
                raise DecisionSchemaError("each term requires string term and def")

    questions = payload.get("questions", [])
    if not isinstance(questions, list):
        raise DecisionSchemaError("questions must be a list")

    seen_ids: set[str] = set()
    for q in questions:
        if not isinstance(q, dict):
            raise DecisionSchemaError("each question must be an object")
        qid = q.get("id")
        if not isinstance(qid, str) or not qid.strip():
            raise DecisionSchemaError("each question requires a non-blank id")
        if qid in seen_ids:
            raise DecisionSchemaError(f"duplicate question id: {qid}")
        seen_ids.add(qid)
        if not isinstance(q.get("title"), str) or not q["title"].strip():
            raise DecisionSchemaError(f"question {qid} requires a non-blank title")

        level = q.get("level")
        if level is not None:
            if level not in VALID_LEVELS:
                raise DecisionSchemaError(f"question {qid} has invalid level: {level}")
            reason = q.get("levelReason")
            if not isinstance(reason, str) or not reason.strip():
                raise DecisionSchemaError(f"question {qid} requires a non-blank levelReason")

        options = q.get("options", [])
        if not isinstance(options, list):
            raise DecisionSchemaError(f"question {qid} options must be a list")
        option_keys: set[str] = set()
        for opt in options:
            if not isinstance(opt, dict):
                raise DecisionSchemaError(f"question {qid} option must be an object")
            k = opt.get("k")
            text = opt.get("text")
            if not isinstance(k, str) or not k.strip() or not isinstance(text, str) or not text.strip():
                raise DecisionSchemaError(f"question {qid} option requires non-blank k and text")
            option_keys.add(k)
            ratings = opt.get("ratings")
            if level == "yours" and ratings:
                raise DecisionSchemaError(f"question {qid} is level 'yours' and must not include ratings")
            if ratings is not None:
                if not isinstance(ratings, dict):
                    raise DecisionSchemaError(f"question {qid} option {k} ratings must be an object")
                for rk, rv in ratings.items():
                    if rk not in axis_keys:
                        raise DecisionSchemaError(f"question {qid} option {k} has unknown axis {rk}")
                    if rv not in VALID_RATINGS:
                        raise DecisionSchemaError(f"question {qid} option {k} has invalid rating {rv}")

        rec = q.get("rec")
        if not isinstance(rec, dict) or not isinstance(rec.get("why"), str) or not rec["why"].strip():
            raise DecisionSchemaError(f"question {qid} requires rec with non-blank why")
        if options:
            if q.get("multi"):
                rec_opts = rec.get("options")
                if not isinstance(rec_opts, list) or not all(o in option_keys for o in rec_opts):
                    raise DecisionSchemaError(f"question {qid} multi rec.options must reference valid option keys")
            else:
                if rec.get("option") not in option_keys:
                    raise DecisionSchemaError(f"question {qid} rec.option must reference a valid option key")

    return payload


def strip_decisions_block(markdown: str) -> str:
    """Remove fenced ```json decisions blocks before posting comments to GitHub."""
    cleaned = _DECISIONS_FENCE_RE.sub("", markdown)
    return re.sub(r"\n{3,}", "\n\n", cleaned).strip()


def extract_visual_html(markdown: str) -> str | None:
    """Extract the HTML payload from a fenced ```html visual block."""
    match = _VISUAL_FENCE_RE.search(markdown)
    if not match:
        return None
    html = match.group(1).strip()
    return html if html else None


def extract_explore_block(markdown: str) -> dict[str, Any] | None:
    """Parse and validate a fenced ```json explore block."""
    match = _EXPLORE_FENCE_RE.search(markdown)
    if not match:
        return None
    try:
        payload = json.loads(match.group(1).strip())
    except json.JSONDecodeError as exc:
        raise DecisionSchemaError(f"invalid explore JSON: {exc}") from exc
    if not isinstance(payload, dict):
        raise DecisionSchemaError("explore block must be a JSON object")
    mode = payload.get("mode")
    if mode not in {"explore", "thread"}:
        raise DecisionSchemaError("explore block mode must be 'explore' or 'thread'")
    if not isinstance(payload.get("q"), str) or not payload["q"].strip():
        raise DecisionSchemaError("explore block requires non-blank q")
    if mode == "explore":
        rows = payload.get("rows")
        if not isinstance(rows, list) or not rows:
            raise DecisionSchemaError("explore mode requires non-empty rows")
    elif not isinstance(payload.get("reply"), str) or not payload["reply"].strip():
        raise DecisionSchemaError("thread mode requires non-blank reply")
    return payload


def _format_answer(q: dict[str, Any]) -> str:
    ans = q.get("answer") or {}
    kind = ans.get("kind")
    if kind == "text":
        return str(ans.get("text") or "").strip()
    if ans.get("options"):
        chosen = set(ans["options"])
        parts = [f"{o['k']}: {o['text']}" for o in q.get("options", []) if o["k"] in chosen]
        return "; ".join(parts) or ", ".join(ans["options"])
    opt_k = ans.get("option")
    if opt_k:
        for o in q.get("options", []):
            if o["k"] == opt_k:
                return f"{opt_k}: {o['text']}"
        return str(opt_k)
    return "(unanswered)"


def render_grill_decisions_md(grill_state: dict[str, Any], issue_number: int, issue_title: str) -> str:
    """Render a self-contained grill-decisions.md for spec-writer and GitHub."""
    axes = grill_state.get("axes") or DEFAULT_AXES
    questions = grill_state.get("questions") or []
    terms = grill_state.get("terms") or []

    answered = [q for q in questions if q.get("status") == "answered"]
    durable = [q for q in answered if q.get("durable")]
    routine = [q for q in answered if not q.get("durable")]
    deferred = [q for q in questions if q.get("status") == "deferred"]

    lines = [
        f"# Grill Decisions: {issue_title}",
        "",
        f"> Issue #{issue_number}: {issue_title}",
        "",
        "## Summary",
        f"- Settled {len(answered)} decision(s) ({len(durable)} locked, {len(routine)} routine) and deferred {len(deferred)}.",
    ]
    if terms:
        lines.append(f"- Defined {len(terms)} domain term(s).")
    if grill_state.get("skipped"):
        lines.append("- Grill was skipped by the operator; spec-writer proceeds directly from intake scope.")

    if terms:
        lines += ["", "## Terms", ""]
        for t in terms:
            avoid = ", ".join(t.get("avoid") or [])
            suffix = f" *Avoid:* {avoid}." if avoid else ""
            lines.append(f"- **{t['term']}**: {t['def']}{suffix}")

    if durable:
        lines += ["", "## Locked decisions"]
        for q in durable:
            lines += ["", f"### {q['id'].upper()}: {q['title']}", "", f"**Decision:** {_format_answer(q)}", ""]
            options = q.get("options") or []
            if options:
                header = "| Option | " + " | ".join(a["name"] for a in axes) + " |"
                sep = "|---|" + "|".join("---" for _ in axes) + "|"
                lines += [header, sep]
                ans = q.get("answer") or {}
                chosen_keys = set(ans.get("options") or ([] if not ans.get("option") else [ans["option"]]))
                for opt in options:
                    label = f"**{opt['k']}: {opt['text']}**" if opt["k"] in chosen_keys else f"{opt['k']}: {opt['text']}"
                    ratings = opt.get("ratings") or {}
                    cells = [ratings.get(a["key"], "—") if ratings.get(a["key"]) != "na" else "—" for a in axes]
                    lines.append(f"| {label} | " + " | ".join(cells) + " |")
                lines.append("")
            rec_why = (q.get("rec") or {}).get("why")
            if rec_why:
                lines.append(f"Trade-off rationale: {rec_why}")

    if routine:
        lines += ["", "## Routine choices", ""]
        for q in routine:
            lines.append(f"- **{q['title']} ({q['id'].upper()}):** {_format_answer(q)}")

    if deferred:
        lines += ["", "## Deferred", ""]
        for q in deferred:
            lines.append(f"- **{q['title']} ({q['id'].upper()}):** Deferred during grill.")

    return "\n".join(lines).strip() + "\n"
