"""Per-job events.jsonl draining, grill state updates, and single-flight visual queueing."""

from __future__ import annotations

from contextlib import contextmanager
from datetime import datetime, timezone
import fcntl
import json
from pathlib import Path
import threading
from typing import Any, Callable

from factory.lib.decisions import (
    default_visual_state,
    extract_decisions_block,
    extract_explore_block,
    extract_visual_html,
    load_grill_state,
    merge_decisions_into_grill,
    save_grill_state,
)


def _now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _atomic_write_text(path: Path, text: str) -> None:
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(text, encoding="utf-8")
    tmp.replace(path)


@contextmanager
def _grill_lock(job_dir: Path):
    lock_path = job_dir / ".grill.lock"
    with lock_path.open("a", encoding="utf-8") as fh:
        fcntl.flock(fh, fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(fh, fcntl.LOCK_UN)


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


def has_pending_events(jobs_dir: Path) -> bool:
    """Fast local check for any job with undrained events.jsonl entries (zero GitHub calls)."""
    if not jobs_dir.is_dir():
        return False
    for folder in jobs_dir.iterdir():
        job_file = folder / "job.json"
        if not job_file.is_file() or not (folder / "events.jsonl").is_file():
            continue
        try:
            handled = int(json.loads(job_file.read_text(encoding="utf-8")).get("events_handled") or 0)
        except (OSError, ValueError, json.JSONDecodeError):
            continue
        if read_pending_events(folder, handled):
            return True
    return False


def read_pending_requests(jobs_dir: Path) -> tuple[int, list[dict[str, Any]]]:
    """Read unhandled global requests (start/sync) from factory/jobs/requests.jsonl."""
    cursor_path = jobs_dir / ".requests-handled"
    handled = 0
    if cursor_path.is_file():
        try:
            handled = int(cursor_path.read_text(encoding="utf-8").strip() or "0")
        except ValueError:
            handled = 0
    req_path = jobs_dir / "requests.jsonl"
    if not req_path.is_file():
        return handled, []
    pending: list[dict[str, Any]] = []
    for raw in req_path.read_text(encoding="utf-8").splitlines():
        raw = raw.strip()
        if not raw:
            continue
        try:
            ev = json.loads(raw)
        except json.JSONDecodeError:
            continue
        if int(ev.get("seq", 0)) > handled:
            pending.append(ev)
    return handled, pending


def has_pending_requests(jobs_dir: Path) -> bool:
    _, pending = read_pending_requests(jobs_dir)
    return bool(pending)


def drain_global_requests(
    jobs_dir: Path,
    *,
    create_issue_fn: Callable[[str, str, list[str]], Any],
) -> dict[str, Any]:
    """Drain global start/sync requests from factory/jobs/requests.jsonl."""
    handled, pending = read_pending_requests(jobs_dir)
    if not pending:
        return {"sync_requested": False, "started": [], "handled": handled}
    sync_requested = False
    started: list[str] = []
    for req in pending:
        seq = int(req.get("seq", handled + 1))
        rtype = req.get("type")
        if rtype == "start":
            title = str(req.get("title") or "").strip()
            body = str(req.get("body") or "").strip()
            labels = [str(l) for l in (req.get("labels") or ["factory", "factory:grill"]) if str(l).strip()]
            if title:
                create_issue_fn(title, body, labels)
                started.append(title)
                sync_requested = True
        elif rtype == "sync":
            sync_requested = True
        handled = seq
    _atomic_write_text(jobs_dir / ".requests-handled", f"{handled}\n")
    return {"sync_requested": sync_requested, "started": started, "handled": handled}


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
    seq: int,
    notes: list[str],
    run_role_fn: Callable[..., str],
) -> None:
    """Execute visualizer and atomically publish visual.html, draining any queued visual notes."""
    current_notes = list(notes)
    while True:
        try:
            report = run_role_fn("visualizer", "visual.md", extra_context={"notes": current_notes})
            html = extract_visual_html(report)
        except Exception:
            html = None

        next_notes: list[str] = []
        with _grill_lock(job_dir):
            state = load_grill_state(job_dir)
            visual = state.get("visual") or default_visual_state()
            state["visual"] = visual
            if html:
                _atomic_write_text(job_dir / "visual.html", html + "\n")
                visual["version"] = int(visual.get("version") or 0) + 1
                visual["at"] = _now()
                visual["note"] = f"v{visual['version']}: updated"
            queued = list(visual.get("queued") or [])
            if queued:
                visual["queued"] = []
                visual["stale"] = False
                visual["drawing"] = {"seq": seq, "since": _now()}
                next_notes = queued
            else:
                visual["drawing"] = None
            save_grill_state(job_dir, state)

        if not next_notes:
            break
        current_notes = next_notes


def drain_job_events(
    job: dict[str, Any],
    job_dir: Path,
    *,
    run_role_fn: Callable[..., str],
    job_cmd_fn: Callable[..., Any],
    async_visual: bool = False,
    visual_threads: list[threading.Thread] | None = None,
) -> dict[str, Any]:
    """Drain pending events from factory/jobs/<job-id>/events.jsonl and update grill.json/job state."""
    handled = int(job.get("events_handled") or 0)
    pending = read_pending_events(job_dir, handled)
    if not pending:
        return job

    with _grill_lock(job_dir):
        state = load_grill_state(job_dir)
        state["agent"] = {"status": "working", "since": _now(), "handled": handled}
        save_grill_state(job_dir, state)

    pending_visual_draws: list[tuple[int, list[str]]] = []

    for ev in pending:
        seq = int(ev.get("seq", handled + 1))
        at = ev.get("at") or _now()
        actions = ev.get("actions") or []
        stage = job["stage"]

        # Check for dual-channel staleness before applying
        invalid = [a for a in actions if not _is_action_valid_for_stage(stage, a.get("type", ""))]
        if invalid and len(invalid) == len(actions):
            with _grill_lock(job_dir):
                state = load_grill_state(job_dir)
                state.setdefault("superseded", []).append(
                    {"seq": seq, "at": at, "stage": stage, "reason": f"job already in stage '{stage}'"}
                )
                save_grill_state(job_dir, state)
            handled = seq
            continue

        with _grill_lock(job_dir):
            state = load_grill_state(job_dir)

        q_by_id = {q["id"]: q for q in state.get("questions") or []}
        grill_answered = False
        needs_info_answers: list[str] = []
        needs_human_answers: list[str] = []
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
                elif stage == "needs-human":
                    needs_human_answers.append(_format_answer_text(q, action))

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
                    if visual is None:
                        state["visual"] = default_visual_state()
                    state["visual"]["stale"] = False
                    state["visual"]["drawing"] = {"seq": seq, "since": _now()}
                    if note_text:
                        visual_request_notes.append(note_text)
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

        if needs_human_answers and stage == "needs-human":
            job_cmd_fn("feedback", job["id"], stdin="\n".join(needs_human_answers))
            stage = "build"
            job["stage"] = stage

        if grill_answered and stage == "grill":
            with _grill_lock(job_dir):
                save_grill_state(job_dir, state)
            report = run_role_fn("grill", "grill.md", extra_context={"seq": seq})
            payload = extract_decisions_block(report)
            if payload:
                merge_decisions_into_grill(state, payload)

        with _grill_lock(job_dir):
            save_grill_state(job_dir, state)

        if requested_visual:
            pending_visual_draws.append((seq, visual_request_notes))

        handled = seq

    with _grill_lock(job_dir):
        state = load_grill_state(job_dir)
        state["agent"] = {"status": "waiting", "since": _now(), "handled": handled}
        save_grill_state(job_dir, state)
    job["events_handled"] = handled

    for seq, notes in pending_visual_draws:
        if async_visual:
            t = threading.Thread(target=_run_visual_draw, args=(job_dir, seq, notes, run_role_fn), daemon=True)
            t.start()
            if visual_threads is not None:
                visual_threads.append(t)
        else:
            _run_visual_draw(job_dir, seq, notes, run_role_fn)

    return job
