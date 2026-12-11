"""Post-merge retrospective trigger, ADR persistence, and lessons-learned deduplication."""

from __future__ import annotations

from pathlib import Path
import re
from typing import Any

from factory.lib.decisions import extract_artifact_block


_ADR_NUM_RE = re.compile(r"^ADR-(\d{4})-.*\.md$")


def should_run_retro(job: dict[str, Any], job_dir: Path) -> bool:
    """True when the job had a grill, multiple rounds, or human feedback."""
    if (job_dir / "grill-decisions.md").is_file():
        return True
    if int(job.get("round") or 0) >= 2:
        return True
    if any(job_dir.glob("feedback-*.md")):
        return True
    return False


def _slugify(text: str) -> str:
    words = re.findall(r"[a-z0-9]+", text.lower())[:5]
    return "-".join(words) or "decision"


def next_adr_filename(adr_dir: Path, slug: str) -> str:
    """Compute the next sequential ADR-XXXX-<slug>.md filename."""
    max_num = 0
    if adr_dir.is_dir():
        for p in adr_dir.iterdir():
            m = _ADR_NUM_RE.match(p.name)
            if m:
                max_num = max(max_num, int(m.group(1)))
    return f"ADR-{max_num + 1:04d}-{_slugify(slug)}.md"


def _normalize_lesson(line: str) -> str:
    cleaned = re.sub(r"^[-*+]\s+", "", line.strip())
    return re.sub(r"\s+", " ", cleaned).lower()


def append_unique_lessons(lessons_path: Path, lessons_markdown: str) -> list[str]:
    """Append concise bullet lessons to lessons_path, skipping duplicates."""
    incoming = [
        re.sub(r"^[-*+]\s+", "", line.strip())
        for line in lessons_markdown.splitlines()
        if re.match(r"^\s*[-*+]\s+\S", line)
    ]
    if not incoming:
        return []

    existing_text = lessons_path.read_text(encoding="utf-8") if lessons_path.is_file() else ""
    seen = {
        _normalize_lesson(line)
        for line in existing_text.splitlines()
        if re.match(r"^\s*[-*+]\s+\S", line)
    }

    added: list[str] = []
    for item in incoming:
        norm = _normalize_lesson(item)
        if norm and norm not in seen:
            seen.add(norm)
            added.append(item)

    if not added:
        return []

    lessons_path.parent.mkdir(parents=True, exist_ok=True)
    if not existing_text.strip():
        header = "# Lessons Learned\n\n"
    else:
        header = existing_text.rstrip() + "\n"
    new_lines = "".join(f"- {item}\n" for item in added)
    lessons_path.write_text(header + new_lines, encoding="utf-8")
    return added


def apply_retro_outputs(
    repo: Path,
    config: dict[str, Any],
    job: dict[str, Any],
    job_dir: Path,
    retro_report: str,
) -> dict[str, Any]:
    """Persist retro.md, ADR draft, and deduplicated lessons learned."""
    (job_dir / "retro.md").write_text(retro_report.strip() + "\n", encoding="utf-8")
    retro_cfg = config.get("retro") or {}
    write_to_repo = bool(retro_cfg.get("write_to_repo", True))
    adr_dir = repo / retro_cfg.get("adr_dir", "docs/adr")
    lessons_file = repo / retro_cfg.get("lessons_file", "docs/lessons-learned.md")

    adr_path: Path | None = None
    adr_content = extract_artifact_block(retro_report, "adr")
    if adr_content:
        slug = job.get("title") or job.get("id") or "decision"
        if write_to_repo:
            try:
                adr_dir.mkdir(parents=True, exist_ok=True)
                adr_path = adr_dir / next_adr_filename(adr_dir, slug)
                adr_path.write_text(adr_content, encoding="utf-8")
            except OSError:
                adr_path = job_dir / "adr.md"
                adr_path.write_text(adr_content, encoding="utf-8")
        else:
            adr_path = job_dir / "adr.md"
            adr_path.write_text(adr_content, encoding="utf-8")

    added_lessons: list[str] = []
    lessons_content = extract_artifact_block(retro_report, "lessons")
    if lessons_content:
        target_lessons = lessons_file if write_to_repo else (job_dir / "lessons-learned.md")
        try:
            added_lessons = append_unique_lessons(target_lessons, lessons_content)
        except OSError:
            added_lessons = append_unique_lessons(job_dir / "lessons-learned.md", lessons_content)

    return {
        "retro_path": job_dir / "retro.md",
        "adr_path": adr_path,
        "added_lessons": added_lessons,
    }
