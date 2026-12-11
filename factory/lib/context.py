"""Pre-flight repository context indexing keyed by git commit hash."""

from __future__ import annotations

import os
from pathlib import Path
import subprocess
import tempfile
from typing import Any, Callable


from factory.lib.paths import resolve_factory_home, resolve_repo_script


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


def ensure_repos_context(
    target_repos: list[dict[str, Any]],
    jobs_dir: Path,
    config: dict[str, Any],
    *,
    factory_home: Path | None = None,
    git_fn: Callable[..., tuple[int, str, str]] = _default_git,
    run_index_fn: Callable[[Path, Path, Path], tuple[int, str, str]] = _default_run_index,
) -> list[dict[str, Any]]:
    """Hash-gated pre-flight indexing across one or more target repositories."""
    import json

    home = factory_home or resolve_factory_home()
    hashes_path = jobs_dir / ".context-hashes.json"
    saved_hashes: dict[str, str] = {}
    if hashes_path.is_file():
        try:
            saved_hashes = json.loads(hashes_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            saved_hashes = {}

    results: list[dict[str, Any]] = []
    sections: list[str] = []
    any_indexed = False

    for repo_info in target_repos:
        repo_path = Path(repo_info["path"])
        name = repo_info.get("name") or repo_path.name
        base_branch = str(repo_info.get("base_branch") or config.get("base_branch") or "main")
        per_repo_out = jobs_dir / f".repo-context-{name}.md"
        current_hash = resolve_context_hash(repo_path, base_branch, git_fn=git_fn)
        if not current_hash:
            results.append({"repo": name, "indexed": False, "skipped": True, "hash": None})
            continue

        if saved_hashes.get(str(repo_path)) == current_hash and per_repo_out.is_file():
            results.append({"repo": name, "indexed": False, "skipped": True, "hash": current_hash, "output": per_repo_out})
        else:
            script = resolve_repo_script(repo_path, "index.sh", factory_home=home)
            if not script.is_file():
                results.append({"repo": name, "indexed": False, "skipped": True, "hash": current_hash})
                continue
            rc, _out, err = run_index_fn(script, repo_path, per_repo_out)
            if rc == 0:
                saved_hashes[str(repo_path)] = current_hash
                any_indexed = True
                results.append({"repo": name, "indexed": True, "skipped": False, "hash": current_hash, "output": per_repo_out})
            else:
                results.append({"repo": name, "indexed": False, "skipped": False, "error": err or f"exit {rc}", "hash": current_hash})

        if per_repo_out.is_file():
            sections.append(f"## Repository: {name} (`{repo_path}`)\n\n" + per_repo_out.read_text(encoding="utf-8").strip())

    if any_indexed:
        _atomic_write_text(hashes_path, json.dumps(saved_hashes, indent=2) + "\n")
    if sections:
        _atomic_write_text(jobs_dir / ".repo-context.md", "# Multi-Repo Context Map\n\n" + "\n\n".join(sections) + "\n")
    return results
