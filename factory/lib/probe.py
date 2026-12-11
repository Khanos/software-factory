"""Tiered runtime provider and model availability prober."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Callable

DEFAULT_TIMEOUT_SECONDS = 5
DEFAULT_CACHE_TTL_SECONDS = 300


def _default_run_cmd(args: list[str], timeout: float) -> tuple[int, str, str]:
    try:
        res = subprocess.run(
            args,
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )
        return res.returncode, res.stdout, res.stderr
    except (OSError, subprocess.TimeoutExpired) as exc:
        return 124, "", str(exc)


def _default_fetch_json(url: str, headers: dict[str, str], timeout: float) -> Any:
    req = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def _atomic_write_json(path: Path, data: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(
        mode="w", encoding="utf-8", dir=path.parent, delete=False
    ) as tmp:
        tmp_path = Path(tmp.name)
        try:
            json.dump(data, tmp, indent=2)
            tmp.write("\n")
            tmp.close()
            tmp_path.replace(path)
        finally:
            tmp_path.unlink(missing_ok=True)


def _parse_model_ids(payload: Any) -> list[str]:
    if isinstance(payload, dict) and isinstance(payload.get("data"), list):
        return [str(item["id"]) for item in payload["data"] if isinstance(item, dict) and item.get("id")]
    if isinstance(payload, dict) and isinstance(payload.get("models"), list):
        ids = []
        for item in payload["models"]:
            if isinstance(item, str):
                ids.append(item)
            elif isinstance(item, dict) and (item.get("id") or item.get("name")):
                ids.append(str(item.get("id") or item.get("name")))
        return ids
    if isinstance(payload, list):
        return [str(item) for item in payload if isinstance(item, str)]
    return []


def _probe_live_models(
    provider_cfg: dict[str, Any],
    *,
    run_cmd: Callable[[list[str], float], tuple[int, str, str]],
    fetch_json: Callable[[str, dict[str, str], float], Any],
    env: dict[str, str],
    timeout: float,
) -> list[str] | None:
    model_list_cmd = provider_cfg.get("model_list_cmd")
    if model_list_cmd:
        code, stdout, _ = run_cmd(list(model_list_cmd), timeout)
        if code == 0 and stdout.strip():
            try:
                parsed = _parse_model_ids(json.loads(stdout))
                if parsed:
                    return parsed
            except json.JSONDecodeError:
                lines = [line.strip() for line in stdout.splitlines() if line.strip()]
                if lines:
                    return lines
        return None

    base_url = provider_cfg.get("base_url")
    if base_url:
        url = base_url.rstrip("/") + "/models"
        headers: dict[str, str] = {"Accept": "application/json"}
        api_key_env = provider_cfg.get("api_key_env")
        if api_key_env and env.get(api_key_env):
            headers["Authorization"] = f"Bearer {env[api_key_env]}"
        try:
            payload = fetch_json(url, headers, timeout)
        except (OSError, ValueError, urllib.error.URLError):
            return None
        ids = _parse_model_ids(payload)
        return ids if ids else None

    return None


def probe_providers(
    config: dict[str, Any],
    *,
    which: Callable[[str], str | None] = shutil.which,
    run_cmd: Callable[[list[str], float], tuple[int, str, str]] = _default_run_cmd,
    fetch_json: Callable[[str, dict[str, str], float], Any] = _default_fetch_json,
    env: dict[str, str] | None = None,
    cache_path: Path | None = None,
    now: float | None = None,
) -> dict[str, Any]:
    """Probe configured providers and return a runtime availability snapshot."""
    current_time = time.time() if now is None else now
    env_map = dict(os.environ) if env is None else env
    probe_cfg = config.get("probe", {})
    timeout = float(probe_cfg.get("timeout_seconds", DEFAULT_TIMEOUT_SECONDS))
    ttl = float(probe_cfg.get("cache_ttl_seconds", DEFAULT_CACHE_TTL_SECONDS))

    if cache_path is not None and cache_path.is_file() and ttl > 0:
        try:
            cached = json.loads(cache_path.read_text(encoding="utf-8"))
            if (
                isinstance(cached, dict)
                and current_time - float(cached.get("probed_at", 0.0)) < ttl
                and isinstance(cached.get("providers"), dict)
            ):
                return cached
        except (OSError, ValueError, TypeError):
            pass

    providers_result: dict[str, dict[str, Any]] = {}
    for name, pcfg in config.get("providers", {}).items():
        if pcfg.get("enabled", True) is False:
            providers_result[name] = {
                "available": False,
                "reason": "disabled",
                "source": "config",
                "models": [],
            }
            continue

        binary = pcfg.get("binary")
        if binary and not which(binary):
            providers_result[name] = {
                "available": False,
                "reason": "binary_not_found",
                "source": "local",
                "models": [],
            }
            continue

        api_key_env = pcfg.get("api_key_env")
        if pcfg.get("require_api_key") and api_key_env and not env_map.get(api_key_env):
            providers_result[name] = {
                "available": False,
                "reason": f"missing_env:{api_key_env}",
                "source": "local",
                "models": [],
            }
            continue

        auth_env_any = list(pcfg.get("auth_env_any", []))
        auth_paths = list(pcfg.get("auth_paths", []))
        if auth_env_any or auth_paths:
            has_env = any(bool(env_map.get(var)) for var in auth_env_any)
            has_path = any(Path(p).expanduser().exists() for p in auth_paths)
            if not (has_env or has_path):
                providers_result[name] = {
                    "available": False,
                    "reason": "auth_not_configured",
                    "source": "local",
                    "models": [],
                }
                continue

        auth_check = pcfg.get("auth_check")
        if auth_check:
            code, _, _ = run_cmd(list(auth_check), timeout)
            if code != 0:
                providers_result[name] = {
                    "available": False,
                    "reason": "auth_failed",
                    "source": "local",
                    "models": [],
                }
                continue

        catalog_models = list(pcfg.get("models", []))
        has_live_source = bool(pcfg.get("model_list_cmd") or pcfg.get("base_url"))
        if has_live_source:
            live_models = _probe_live_models(
                pcfg,
                run_cmd=run_cmd,
                fetch_json=fetch_json,
                env=env_map,
                timeout=timeout,
            )
            if live_models is not None:
                if catalog_models:
                    live_set = set(live_models)
                    models = [m for m in catalog_models if m in live_set]
                else:
                    models = live_models
                providers_result[name] = {
                    "available": bool(models),
                    "reason": "ok" if models else "no_matching_models",
                    "source": "live",
                    "models": models,
                }
                continue
            providers_result[name] = {
                "available": bool(catalog_models),
                "reason": "ok" if catalog_models else "no_models_configured",
                "source": "catalog_fallback",
                "models": catalog_models,
            }
            continue

        providers_result[name] = {
            "available": bool(catalog_models),
            "reason": "ok" if catalog_models else "no_models_configured",
            "source": "catalog",
            "models": catalog_models,
        }

    snapshot = {
        "probed_at": current_time,
        "providers": providers_result,
    }
    if cache_path is not None:
        try:
            _atomic_write_json(cache_path, snapshot)
        except OSError:
            pass
    return snapshot
