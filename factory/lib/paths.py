"""Dynamic path resolution for local/global factory execution and multi-repo workspaces."""

from __future__ import annotations

import os
from pathlib import Path
import subprocess
from typing import Any


def resolve_factory_home() -> Path:
    """Resolve FACTORY_HOME from env or the root directory containing factory/."""
    env_home = os.environ.get("FACTORY_HOME", "").strip()
    if env_home:
        return Path(env_home).expanduser().resolve()
    return Path(__file__).resolve().parents[2]


def resolve_jobs_dir(cwd: Path | None = None, factory_home: Path | None = None) -> Path:
    """Resolve JOBS_DIR: explicit env -> local ./factory/jobs -> global $FACTORY_HOME/jobs."""
    env_jobs = os.environ.get("FACTORY_JOBS_DIR", "").strip()
    if env_jobs:
        return Path(env_jobs).expanduser().resolve()
    here = (cwd or Path.cwd()).resolve()
    home = (factory_home or resolve_factory_home()).resolve()
    if (here / "factory" / "config.json").is_file():
        return here / "factory" / "jobs"
    return home / "jobs"


def is_git_repo(path: Path) -> bool:
    return (path / ".git").exists()


def detect_base_branch(repo: Path, default: str = "main") -> str:
    res = subprocess.run(
        ["git", "symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
        cwd=repo,
        text=True,
        capture_output=True,
        check=False,
    )
    if res.returncode == 0 and res.stdout.strip():
        ref = res.stdout.strip()
        return ref.split("/", 1)[1] if "/" in ref else ref
    res2 = subprocess.run(
        ["git", "rev-parse", "--abbrev-ref", "HEAD"],
        cwd=repo,
        text=True,
        capture_output=True,
        check=False,
    )
    if res2.returncode == 0 and res2.stdout.strip() and res2.stdout.strip() != "HEAD":
        return res2.stdout.strip()
    return default


def _repo_entry(path: Path, default_base: str = "main") -> dict[str, Any]:
    resolved = path.expanduser().resolve()
    return {
        "name": resolved.name,
        "path": str(resolved),
        "base_branch": detect_base_branch(resolved, default=default_base) if is_git_repo(resolved) else default_base,
        "pr_url": None,
        "status": "pending",
    }


def discover_target_repos(
    repo_args: list[str] | None = None,
    cwd: Path | None = None,
    default_base: str = "main",
) -> list[dict[str, Any]]:
    """Resolve explicit --repo flags, current Git repo, or child Git repos in a parent workspace."""
    if repo_args:
        seen: set[str] = set()
        out: list[dict[str, Any]] = []
        for raw in repo_args:
            p = Path(raw).expanduser().resolve()
            key = str(p)
            if key not in seen:
                seen.add(key)
                out.append(_repo_entry(p, default_base=default_base))
        return out

    here = (cwd or Path.cwd()).resolve()
    if is_git_repo(here):
        return [_repo_entry(here, default_base=default_base)]

    children = [
        child for child in sorted(here.iterdir())
        if child.is_dir() and not child.name.startswith(".") and is_git_repo(child)
    ]
    return [_repo_entry(child, default_base=default_base) for child in children]


def resolve_repo_script(repo_path: Path, script_name: str, factory_home: Path | None = None) -> Path:
    """Lookup <repo>/.factory/<script> -> <repo>/factory/<script> -> <FACTORY_HOME>/factory/<script>."""
    candidates = [
        repo_path / ".factory" / script_name,
        repo_path / "factory" / script_name,
        (factory_home or resolve_factory_home()) / "factory" / script_name,
    ]
    for candidate in candidates:
        if candidate.is_file():
            return candidate
    return candidates[-1]


def job_worktree_path(job_dir: Path, repo_name: str) -> Path:
    """Isolated per-repo worktree path under $JOBS_DIR/<job-id>/worktrees/<repo-name>."""
    return job_dir / "worktrees" / repo_name
