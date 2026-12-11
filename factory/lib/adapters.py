"""Provider adapters, normalized usage parsing, and error classification."""

from __future__ import annotations

import json
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from factory.lib.router import ExecutionTarget

REPORT_SCHEMA = {
    "type": "object",
    "properties": {"report": {"type": "string"}},
    "required": ["report"],
    "additionalProperties": False,
}


@dataclass
class ProviderInvocation:
    kind: str
    target: ExecutionTarget
    argv: list[str]
    cwd: Path
    effort_applied: str
    result_file: Path | None = None


@dataclass
class ParsedResult:
    ok: bool
    report: str | None
    usage: dict[str, int] | None
    error_detail: str


def build_invocation(
    provider_cfg: dict[str, Any],
    target: ExecutionTarget,
    *,
    access: str,
    worktree: Path,
    scratch_dir: Path,
) -> ProviderInvocation:
    """Build the CLI invocation for an execution target and access mode."""
    kind = provider_cfg["kind"]
    binary = provider_cfg.get("binary", kind.split("-")[0])
    supports_effort = bool(provider_cfg.get("supports_effort", False))
    effort_applied = target.effort if supports_effort else "unsupported"

    if kind == "claude-cli":
        perm_mode = "acceptEdits" if access == "workspace-write" else "plan"
        argv = [
            binary,
            "-p",
            "--output-format",
            "json",
            "--permission-mode",
            perm_mode,
        ]
        if target.model and target.model != "default":
            argv.extend(["--model", target.model])
        if supports_effort:
            argv.extend(["--effort", target.effort])
        return ProviderInvocation(
            kind=kind,
            target=target,
            argv=argv,
            cwd=worktree,
            effort_applied=effort_applied,
        )

    if kind in {"codex-cli", "openai-compat"}:
        sandbox = "workspace-write" if access == "workspace-write" else "read-only"
        schema_file = scratch_dir / f"{target.provider}-{target.model.replace('/', '_')}-schema.json"
        result_file = scratch_dir / f"{target.provider}-{target.model.replace('/', '_')}-result.json"
        schema_file.write_text(json.dumps(REPORT_SCHEMA), encoding="utf-8")
        argv = [
            binary,
            "-a",
            "never",
            "exec",
            "--ephemeral",
            "--json",
            "--sandbox",
            sandbox,
            "--cd",
            str(worktree),
            "--output-schema",
            str(schema_file),
            "-o",
            str(result_file),
        ]
        if target.model and target.model != "default":
            argv.extend(["--model", target.model])
        if supports_effort:
            argv.extend(["-c", f'model_reasoning_effort="{target.effort}"'])
        if kind == "openai-compat":
            base_url = provider_cfg.get("base_url", "")
            api_key_env = provider_cfg.get("api_key_env", "OPENAI_API_KEY")
            provider_id = re.sub(r"[^a-zA-Z0-9_]", "_", target.provider)
            argv.extend([
                "-c", f'model_provider="{provider_id}"',
                "-c", f'model_providers.{provider_id}.name="{provider_id}"',
                "-c", f'model_providers.{provider_id}.base_url="{base_url}"',
                "-c", f'model_providers.{provider_id}.env_key="{api_key_env}"',
            ])
        argv.append("-")
        return ProviderInvocation(
            kind=kind,
            target=target,
            argv=argv,
            cwd=worktree,
            effort_applied=effort_applied,
            result_file=result_file,
        )

    if kind == "gemini-cli":
        argv = [binary, "--output-format", "json"]
        if target.model and target.model != "default":
            argv.extend(["--model", target.model])
        if access == "workspace-write":
            argv.extend(["--approval-mode", "yolo"])
        else:
            argv.extend(["--approval-mode", "plan"])
        if supports_effort:
            argv.extend(["--thinking-level", target.effort])
        return ProviderInvocation(
            kind=kind,
            target=target,
            argv=argv,
            cwd=worktree,
            effort_applied=effort_applied,
        )

    raise ValueError(f"unsupported provider kind {kind!r}")


def _extract_codex_events(stdout: str) -> list[dict[str, Any]]:
    events: list[dict[str, Any]] = []
    for line in stdout.splitlines():
        try:
            obj = json.loads(line)
            if isinstance(obj, dict):
                events.append(obj)
        except json.JSONDecodeError:
            continue
    return events


def parse_invocation_result(
    invocation: ProviderInvocation,
    *,
    exit_code: int,
    stdout: str,
    stderr: str,
) -> ParsedResult:
    """Parse normalized report text and token usage from provider output."""
    if invocation.kind in {"codex-cli", "openai-compat"}:
        events = _extract_codex_events(stdout)
        raw_usage = next(
            (e.get("usage") for e in reversed(events) if e.get("type") == "turn.completed"),
            None,
        )
        usage = None
        if isinstance(raw_usage, dict):
            cached = int(raw_usage.get("cached_input_tokens", 0) or 0)
            inp = int(raw_usage.get("input_tokens", 0) or 0)
            usage = {
                "input_tokens": max(0, inp - cached),
                "cache_read_tokens": cached,
                "cache_write_tokens": 0,
                "output_tokens": int(raw_usage.get("output_tokens", 0) or 0),
            }
        if exit_code != 0 or not invocation.result_file or not invocation.result_file.is_file():
            errors = [
                e.get("message") or (e.get("error") or {}).get("message")
                for e in events
                if e.get("type") in {"error", "turn.failed"}
            ]
            detail = next((err for err in reversed(errors) if err), stderr.strip() or stdout.strip())
            return ParsedResult(ok=False, report=None, usage=usage, error_detail=detail or "no result")
        try:
            payload = json.loads(invocation.result_file.read_text(encoding="utf-8"))
            report = payload.get("report") if isinstance(payload, dict) else None
        except (OSError, json.JSONDecodeError) as exc:
            return ParsedResult(ok=False, report=None, usage=usage, error_detail=str(exc))
        if not isinstance(report, str) or not report.strip():
            return ParsedResult(ok=False, report=None, usage=usage, error_detail="empty report field")
        return ParsedResult(ok=True, report=report, usage=usage, error_detail="")

    if invocation.kind == "claude-cli":
        if exit_code != 0:
            return ParsedResult(
                ok=False, report=None, usage=None, error_detail=(stderr.strip() or stdout.strip() or "claude failed")
            )
        usage = None
        report: str | None = None
        try:
            payload = json.loads(stdout)
            if isinstance(payload, dict):
                if payload.get("is_error"):
                    return ParsedResult(
                        ok=False,
                        report=None,
                        usage=None,
                        error_detail=str(payload.get("result") or stderr.strip() or "claude returned error"),
                    )
                raw_result = payload.get("result")
                report = raw_result if isinstance(raw_result, str) else None
                raw_usage = payload.get("usage")
                if isinstance(raw_usage, dict):
                    usage = {
                        "input_tokens": int(raw_usage.get("input_tokens", 0) or 0),
                        "cache_read_tokens": int(raw_usage.get("cache_read_input_tokens", 0) or 0),
                        "cache_write_tokens": int(raw_usage.get("cache_creation_input_tokens", 0) or 0),
                        "output_tokens": int(raw_usage.get("output_tokens", 0) or 0),
                    }
        except json.JSONDecodeError:
            report = stdout.strip() or None
        if not report:
            return ParsedResult(ok=False, report=None, usage=usage, error_detail="empty claude output")
        return ParsedResult(ok=True, report=report, usage=usage, error_detail="")

    if invocation.kind == "gemini-cli":
        if exit_code != 0:
            return ParsedResult(
                ok=False, report=None, usage=None, error_detail=(stderr.strip() or stdout.strip() or "gemini failed")
            )
        usage = None
        report = None
        try:
            payload = json.loads(stdout)
            if isinstance(payload, dict):
                raw_resp = payload.get("response") or payload.get("result")
                report = raw_resp if isinstance(raw_resp, str) else None
                stats = payload.get("stats") or {}
                if isinstance(stats, dict) and isinstance(stats.get("models"), dict):
                    inp = out = cached = 0
                    for mstats in stats["models"].values():
                        tokens = (mstats or {}).get("tokens") or {}
                        inp += int(tokens.get("prompt", 0) or 0)
                        out += int(tokens.get("candidates", 0) or 0)
                        cached += int(tokens.get("cached", 0) or 0)
                    usage = {
                        "input_tokens": max(0, inp - cached),
                        "cache_read_tokens": cached,
                        "cache_write_tokens": 0,
                        "output_tokens": out,
                    }
        except json.JSONDecodeError:
            report = stdout.strip() or None
        if not report:
            return ParsedResult(ok=False, report=None, usage=usage, error_detail="empty gemini output")
        return ParsedResult(ok=True, report=report, usage=usage, error_detail="")

    raise ValueError(f"unsupported provider kind {invocation.kind!r}")


_ERROR_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("provider_rate_limit", re.compile(r"\b429\b|rate[\s_-]*limit|too many requests|resource[\s_-]*exhausted", re.I)),
    ("provider_quota", re.compile(r"insufficient[\s_-]*quota|quota[\s_-]*exceeded|billing|credit balance", re.I)),
    ("provider_auth_deprecated", re.compile(r"no longer supported|please migrate to|GOOGLE_CLOUD_PROJECT", re.I)),
    ("provider_model_unsupported", re.compile(r"not supported when using codex|model.*not supported|unsupported model|model_not_found|does not exist", re.I)),
    ("provider_auth", re.compile(r"\b401\b|\b403\b|unauthorized|invalid[\s_-]*api[\s_-]*key|not logged in|authentication failed", re.I)),
    ("provider_timeout", re.compile(r"timed[\s_-]*out|timeout|deadline[\s_-]*exceeded", re.I)),
    ("provider_outage", re.compile(r"\b50[0234]\b|overloaded|service unavailable|connection refused|econnrefused|network error", re.I)),
)


def classify_error(
    exit_code: int,
    stdout: str,
    stderr: str,
    *,
    detail: str = "",
    invalid_report: bool = False,
) -> tuple[str, bool]:
    """Return (error_class, is_provider_error). Provider errors trigger fallback; task errors fail fast."""
    if invalid_report:
        return "task_invalid_report", False
    if exit_code == 124:
        return "provider_timeout", True
    haystack = "\n".join(part for part in (detail, stderr, stdout) if part)
    for label, pattern in _ERROR_PATTERNS:
        if pattern.search(haystack):
            return label, True
    if exit_code != 0:
        return "provider_cli_crash", True
    return "task_error", False
