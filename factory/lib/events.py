"""Per-job events.jsonl draining, grill state updates, and single-flight visual queueing."""

from __future__ import annotations

from datetime import datetime, timezone
import json
from pathlib import Path
from typing import Any, Callable

from factory.lib.decisions import (
    extract_decisions_block,
    extract_explore_block,
    extract_visual_html,
)


def _now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _atomic_write_text(path: Path, text: str) -> None:
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(text, encoding="utf-8")
    tmp.replace(path)


def load_grill_state(job_dir: Path) -> dict[str, Any]:
    path = job_dir / "grill.json"
    if path.exists():
        return json.loads(path.read_text(encoding="utf-8"))
    return {
        "agent": {"status": "waiting", "since": _now(), "handled": 0},
        "note": None,
        "terms": [],
        "questions": [],
        "visual": None,
        "superseded": [],
        "done": False,
        "skipped": False,
    }


def save_grill_state(job_dir: Path, state: dict[str, Any]) -> None:
    _atomic_write_text(job_dir / "grill.json", json.dumps(state, indent=2) + "\n")


def read_pending_events(job_dir: Path, handled_seq: int) -> list[dict[str, Any]]:
    path = job_dir / "events.jsonl"
    if not path.exists():
        return []
    pending: list[dict[str, Any]] = []
    for raw in path.read_text(encoding="utf-8").splitlines():
        raw = raw.strip()
        if not raw:
            continue
        try:
            ev = json.loads(raw)
        except json.JSONDecodeError:
            continue
        if int(ev.get("seq", 0)) > handled_seq:
            pending.append(ev)
    return pending


def _merge_grill_payload(state: dict[str, Any], payload: dict[str, Any]) -> None:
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


def _format_answer_text(q: dict[str, Any], action: dict[str, Any]) -> str:
    kind = action.get("kind")
    if kind == "text":
        return f"{q['id'].upper()} ({q.get('title', '')}): {action.get('text', '').strip()}"
    if action.get("options"):
        return f"{q['id'].upper()} ({q.get('title', '')}): {', '.join(action['options'])}"
    return f"{q['id'].upper()} ({q.get('title', '')}): {action.get('option', '')}"


def _is_action_valid_for_stage(stage: str, action_type: str) -> bool:
    if stage in {"merged", "rejected"}:
        return False
    if action_type in {"finish", "skip"}:
        return stage == "grill"
    if action_type in {"feedback", "approve"}:
        return stage == "needs-human"
    if action_type == "reject":
        return stage in {"needs-info", "grill", "needs-human"}
    if action_type in {"explore", "thread", "answer", "defer", "reopen"}:
        return stage in {"needs-info", "grill", "needs-human"}
    if action_type in {"visualize", "visual-feedback"}:
        return stage in {"grill", "spec", "needs-human"}
    return False


def _run_visual_draw(
    job_dir: Path,
    state: dict[str, Any],
    seq: int,
    notes: list[str],
    run_role_fn: Callable[..., str],
) -> None:
    visual = state.get("visual") or {
        "kind": "prototype",
        "version": 0,
        "stale": False,
        "drawing": None,
        "queued": [],
        "thread": [],
    }
    state["visual"] = visual
    visual["stale"] = False
    visual["drawing"] = {"seq": seq, "since": _now()}
    save_grill_state(job_dir, state)

    report = run_role_fn("visualizer", "visual.md", extra_context={"notes": notes})
    html = extract_visual_html(report)
    if html:
        _atomic_write_text(job_dir / "visual.html", html + "\n")
        visual["version"] = int(visual.get("version") or 0) + 1
        visual["at"] = _now()
        visual["note"] = f"v{visual['version']}: updated"
    visual["drawing"] = None
    queued = list(visual.get("queued") or [])
    visual["queued"] = []
    save_grill_state(job_dir, state)

    if queued:
        _run_visual_draw(job_dir, state, seq, queued, run_role_fn)


def drain_job_events(
    job: dict[str, Any],
    job_dir: Path,
    *,
    run_role_fn: Callable[..., str],
    job_cmd_fn: Callable[..., Any],
) -> dict[str, Any]:
    """Drain pending events from factory/jobs/<job-id>/events.jsonl and update grill.json/job state."""
    handled = int(job.get("events_handled") or 0)
    pending = read_pending_events(job_dir, handled)
    if not pending:
        return job

    state = load_grill_state(job_dir)
    state["agent"] = {"status": "working", "since": _now(), "handled": handled}
    save_grill_state(job_dir, state)

    for ev in pending:
        seq = int(ev.get("seq", handled + 1))
        at = ev.get("at") or _now()
        actions = ev.get("actions") or []
        stage = job["stage"]

        # Check for dual-channel staleness before applying
        invalid = [a for a in actions if not _is_action_valid_for_stage(stage, a.get("type", ""))]
        if invalid and len(invalid) == len(actions):
            state.setdefault("superseded", []).append(
                {"seq": seq, "at": at, "stage": stage, "reason": f"job already in stage '{stage}'"}
            )
            handled = seq
            continue

        q_by_id = {q["id"]: q for q in state.get("questions") or []}
        grill_answered = False
        needs_info_answers: list[str] = []
        visual_request_notes: list[str] = []
        requested_visual = False

        for action in actions:
            atype = action.get("type", "")
            if not _is_action_valid_for_stage(stage, atype):
                state.setdefault("superseded", []).append(
                    {"seq": seq, "at": at, "stage": stage, "action": atype, "reason": f"invalid for stage '{stage}'"}
                )
                continue

            qid = action.get("q")
            q = q_by_id.get(qid) if qid else None

            if atype == "answer" and q is not None:
                ans: dict[str, Any] = {"kind": action.get("kind", "option")}
                for k in ("option", "options", "text"):
                    if k in action:
                        ans[k] = action[k]
                q["answer"] = ans
                q["status"] = "answered"
                q["updated"] = False
                if state.get("visual"):
                    state["visual"]["stale"] = True
                if stage == "grill":
                    grill_answered = True
                elif stage == "needs-info":
                    needs_info_answers.append(_format_answer_text(q, action))

            elif atype == "defer" and q is not None:
                q["status"] = "deferred"

            elif atype == "reopen" and q is not None:
                q["status"] = "reopened"
                q["answer"] = None
                if state.get("visual"):
                    state["visual"]["stale"] = True

            elif atype == "explore" and q is not None:
                report = run_role_fn("explore", "explore.md", extra_context={"mode": "explore", "q": qid})
                parsed = extract_explore_block(report)
                if parsed:
                    q["explore"] = {"at": _now(), "rows": parsed["rows"]}

            elif atype == "thread" and q is not None:
                text = str(action.get("text") or "").strip()
                if text:
                    q.setdefault("thread", []).append({"who": "user", "text": text, "at": at})
                    report = run_role_fn("explore", "explore.md", extra_context={"mode": "thread", "q": qid, "text": text})
                    parsed = extract_explore_block(report)
                    if parsed and parsed.get("reply"):
                        q["thread"].append({"who": "agent", "text": parsed["reply"], "at": _now()})

            elif atype in {"visualize", "visual-feedback"}:
                note_text = str(action.get("text") or "").strip()
                visual = state.get("visual")
                if visual and visual.get("drawing"):
                    visual.setdefault("queued", []).append(note_text or "regenerate")
                    if atype == "visual-feedback" and note_text:
                        visual.setdefault("thread", []).append({"who": "user", "text": note_text, "at": at})
                else:
                    requested_visual = True
                    if note_text:
                        visual_request_notes.append(note_text)
                        if visual is None:
                            state["visual"] = {
                                "kind": "prototype",
                                "version": 0,
                                "stale": False,
                                "drawing": None,
                                "queued": [],
                                "thread": [],
                            }
                        state["visual"].setdefault("thread", []).append({"who": "user", "text": note_text, "at": at})

            elif atype == "finish":
                job_cmd_fn("finish-grill", job["id"])
                stage = "spec"
                job["stage"] = stage

            elif atype == "skip":
                job_cmd_fn("finish-grill", job["id"], "--skip")
                stage = "spec"
                job["stage"] = stage

            elif atype == "feedback":
                text = str(action.get("text") or "").strip()
                if text:
                    job_cmd_fn("feedback", job["id"], stdin=text)
                    stage = "build"
                    job["stage"] = stage

            elif atype == "approve":
                job_cmd_fn("merge", job["id"])
                stage = "merged"
                job["stage"] = stage

            elif atype == "reject":
                reason = str(action.get("text") or "Rejected from dashboard.").strip()
                job_cmd_fn("reject", job["id"], stdin=reason)
                stage = "rejected"
                job["stage"] = stage

        if needs_info_answers and stage == "needs-info":
            job_cmd_fn("answer", job["id"], stdin="\n".join(needs_info_answers))
            stage = "intake"
            job["stage"] = stage

        if grill_answered and stage == "grill":
            save_grill_state(job_dir, state)
            report = run_role_fn("grill", "grill.md", extra_context={"seq": seq})
            payload = extract_decisions_block(report)
            if payload:
                _merge_grill_payload(state, payload)

        if requested_visual:
            _run_visual_draw(job_dir, state, seq, visual_request_notes, run_role_fn)

        handled = seq

    state["agent"] = {"status": "waiting", "since": _now(), "handled": handled}
    save_grill_state(job_dir, state)
    job["events_handled"] = handled
    return job
