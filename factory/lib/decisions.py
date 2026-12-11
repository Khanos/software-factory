"""Structured decision card parsing, validation, stripping, and Markdown rendering."""

from __future__ import annotations

from datetime import datetime, timezone
import json
from pathlib import Path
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


def extract_artifact_block(markdown: str, tag: str) -> str | None:
    """Extract a fenced ```markdown <tag> block (e.g. investigation, plan, adr, lessons)."""
    pattern = re.compile(
        rf"(?:^|\n)```(?:markdown|md)[ \t]+{re.escape(tag)}[ \t]*\n(.*?)\n```[ \t]*(?=\n|$)",
        re.DOTALL,
    )
    match = pattern.search(markdown)
    if not match:
        return None
    content = match.group(1).strip()
    return content + "\n" if content else None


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


def render_design_md(job: dict[str, Any], job_dir: Path, grill_decisions_md: str) -> str:
    """Consolidate investigation.md, grill-decisions.md, and target_repos into Stage 1's design.md."""
    title = job.get("title") or job.get("id") or "Design"
    target_repos = job.get("target_repos") or []
    inv_path = job_dir / "investigation.md"
    investigation = inv_path.read_text(encoding="utf-8").strip() if inv_path.is_file() else ""

    lines = [
        f"# Design: {title}",
        "",
        "## Summary",
        f"- Consolidated design document for `{job.get('id', 'job')}` bridging Stage 1 (Grill) to Stage 2 (Spec).",
        f"- Target repositories: {len(target_repos) or 1}.",
    ]
    if (job_dir / "design-visual.html").is_file() or (job_dir / "visual.html").is_file():
        lines.append("- Reconciled visual preview exported to `design-visual.html`.")
    lines += [
        "",
        "## Target Repositories",
        "",
    ]
    if target_repos:
        for r in target_repos:
            lines.append(f"- **{r['name']}**: `{r['path']}` (base: `{r.get('base_branch', 'main')}`)")
    else:
        lines.append("- Current repository")

    if investigation:
        lines += ["", "## Investigation", "", investigation]

    lines += ["", "## Settled Decisions", "", grill_decisions_md.strip()]
    return "\n".join(lines).strip() + "\n"


def _now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def default_visual_state(kind: str = "prototype") -> dict[str, Any]:
    return {
        "kind": kind,
        "version": 0,
        "stale": False,
        "drawing": None,
        "queued": [],
        "thread": [],
    }


def load_grill_state(job_dir: Path) -> dict[str, Any]:
    path = job_dir / "grill.json"
    if path.exists():
        return json.loads(path.read_text(encoding="utf-8"))
    return {
        "agent": {"status": "waiting", "since": _now_iso(), "handled": 0},
        "note": None,
        "terms": [],
        "questions": [],
        "visual": None,
        "superseded": [],
        "done": False,
        "skipped": False,
    }


def save_grill_state(job_dir: Path, state: dict[str, Any]) -> None:
    path = job_dir / "grill.json"
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(state, indent=2) + "\n", encoding="utf-8")
    tmp.replace(path)


def merge_decisions_into_grill(state: dict[str, Any], payload: dict[str, Any]) -> dict[str, Any]:
    """Merge structured decision cards into a grill state dict without losing answers or threads."""
    if payload.get("axes"):
        state["axes"] = payload["axes"]
    if "note" in payload:
        state["note"] = payload["note"]
    if "done" in payload:
        state["done"] = bool(payload["done"])
    existing_terms = {t["term"]: i for i, t in enumerate(state.get("terms") or [])}
    for term in payload.get("terms") or []:
        if term["term"] in existing_terms:
            state["terms"][existing_terms[term["term"]]] = term
        else:
            state.setdefault("terms", []).append(term)
            existing_terms[term["term"]] = len(state["terms"]) - 1
    existing_q = {q["id"]: i for i, q in enumerate(state.get("questions") or [])}
    for q in payload.get("questions") or []:
        qid = q["id"]
        if qid in existing_q:
            cur = state["questions"][existing_q[qid]]
            for k, v in q.items():
                if k not in {"status", "answer", "thread", "explore"}:
                    cur[k] = v
        else:
            state.setdefault("questions", []).append(
                {"status": "open", "deps": [], "options": [], "thread": [], "durable": False, "updated": False, **q}
            )
            existing_q[qid] = len(state["questions"]) - 1
    return state


def should_grill(job: dict[str, Any], issue_labels: list[str] | None = None, grill_label: str = "factory:grill") -> bool:
    """True when intake rated high risk/complexity or the issue carries the grill label."""
    intake = job.get("intake") or {}
    if intake.get("risk") == "high" or intake.get("complexity") == "high":
        return True
    labels = set(issue_labels if issue_labels is not None else (job.get("issue_labels") or []))
    return grill_label in labels
