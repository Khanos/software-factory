"""Pre-flight repository context indexing keyed by git commit hash."""

from __future__ import annotations

import os
from pathlib import Path
import subprocess
import tempfile
from typing import Any, Callable


def _default_git(repo: Path, *args: str) -> tuple[int, str, str]:
    res = subprocess.run(["git", *args], cwd=repo, text=True, capture_output=True, check=False)
    return res.returncode, res.stdout.strip(), res.stderr.strip()


def _default_run_index(script: Path, repo: Path, output_path: Path) -> tuple[int, str, str]:
    env = dict(os.environ)
    env["FACTORY_CONTEXT_OUT"] = str(output_path)
    res = subprocess.run(["bash", str(script)], cwd=repo, env=env, text=True, capture_output=True, check=False)
    return res.returncode, res.stdout, res.stderr


def _atomic_write_text(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as tmp:
        tmp_path = Path(tmp.name)
        try:
            tmp.write(text)
            tmp.close()
            tmp_path.replace(path)
        finally:
            tmp_path.unlink(missing_ok=True)


def resolve_context_hash(
    repo: Path,
    base_branch: str = "main",
    *,
    git_fn: Callable[..., tuple[int, str, str]] = _default_git,
) -> str | None:
    """Resolve commit SHA for origin/<base_branch>, falling back to HEAD."""
    rc, out, _ = git_fn(repo, "rev-parse", f"origin/{base_branch}")
    if rc == 0 and out:
        return out
    rc, out, _ = git_fn(repo, "rev-parse", "HEAD")
    if rc == 0 and out:
        return out
    return None


def ensure_repo_context(
    repo: Path,
    jobs_dir: Path,
    config: dict[str, Any],
    *,
    git_fn: Callable[..., tuple[int, str, str]] = _default_git,
    run_index_fn: Callable[[Path, Path, Path], tuple[int, str, str]] = _default_run_index,
) -> dict[str, Any]:
    """Run factory/index.sh only when origin/<base_branch> (or HEAD) differs from .context-hash."""
    ctx_cfg = config.get("context") or {}
    script = repo / ctx_cfg.get("index_script", "factory/index.sh")
    output_path = jobs_dir / ".repo-context.md"
    hash_path = jobs_dir / ".context-hash"
    base_branch = str(config.get("base_branch") or "main")

    current_hash = resolve_context_hash(repo, base_branch, git_fn=git_fn)
    if not current_hash:
        return {"indexed": False, "skipped": True, "reason": "no git hash", "hash": None, "output": output_path}

    cached_hash = hash_path.read_text(encoding="utf-8").strip() if hash_path.is_file() else ""
    if cached_hash == current_hash and output_path.is_file():
        return {"indexed": False, "skipped": True, "reason": "hash unchanged", "hash": current_hash, "output": output_path}

    if not script.is_file():
        return {"indexed": False, "skipped": True, "reason": "index.sh missing", "hash": current_hash, "output": output_path}

    rc, _stdout, stderr = run_index_fn(script, repo, output_path)
    if rc != 0:
        return {"indexed": False, "skipped": False, "error": stderr or f"exit {rc}", "hash": current_hash, "output": output_path}

    _atomic_write_text(hash_path, current_hash + "\n")
    return {"indexed": True, "skipped": False, "hash": current_hash, "output": output_path}
