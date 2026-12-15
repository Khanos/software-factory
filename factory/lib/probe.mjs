import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { atomicWriteText, expandHome } from "./paths.mjs";

const DEFAULT_TIMEOUT_SECONDS = 15;
const DEFAULT_CACHE_TTL_SECONDS = 300;

const AUTH_DEPRECATED_RE = /no longer supported|please migrate to|GOOGLE_CLOUD_PROJECT/i;
const MODEL_UNSUPPORTED_RE = /not supported when using codex|model.*not supported|unsupported model|model_not_found/i;
const AUTH_FAILED_RE = /\b401\b|\b403\b|unauthorized|invalid[\s_-]*api[\s_-]*key|not logged in|authentication failed/i;

export function defaultWhich(binName) {
  const pathEnv = process.env.PATH || "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const full = path.join(dir, binName);
    try {
      fs.accessSync(full, fs.constants.X_OK);
      return full;
    } catch {}
  }
  return null;
}

export function defaultRunCmd(argv, timeoutSeconds) {
  const res = spawnSync(argv[0], argv.slice(1), {
    encoding: "utf-8",
    timeout: Math.max(1000, Math.floor(timeoutSeconds * 1000)),
  });
  if (res.error) {
    return [124, res.stdout || "", String(res.error.message || res.error)];
  }
  return [res.status ?? 1, res.stdout || "", res.stderr || ""];
}

export function defaultRunCmdAsync(argv, timeoutSeconds) {
  return new Promise((resolve) => {
    const ms = Math.max(1000, Math.floor(timeoutSeconds * 1000));
    let stdout = "";
    let stderr = "";
    let settled = false;
    const child = spawn(argv[0], argv.slice(1), {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill("SIGTERM"); } catch {}
      resolve([124, stdout, stderr || "timed out"]);
    }, ms);
    child.stdout?.setEncoding("utf-8");
    child.stderr?.setEncoding("utf-8");
    child.stdout?.on("data", (c) => { stdout += c; });
    child.stderr?.on("data", (c) => { stderr += c; });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve([124, stdout, String(err.message || err)]);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve([code ?? 1, stdout, stderr]);
    });
  });
}

export async function defaultFetchJson(url, headers, timeoutSeconds) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), Math.max(1000, Math.floor(timeoutSeconds * 1000)));
  try {
    const resp = await fetch(url, { headers, signal: ctrl.signal });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    return await resp.json();
  } finally {
    clearTimeout(timer);
  }
}

function parseModelIds(payload) {
  if (payload && typeof payload === "object" && Array.isArray(payload.data)) {
    return payload.data.filter((x) => x && x.id).map((x) => String(x.id));
  }
  if (payload && typeof payload === "object" && Array.isArray(payload.models)) {
    return payload.models.map((x) => (typeof x === "string" ? x : String(x?.id || x?.name || ""))).filter(Boolean);
  }
  if (Array.isArray(payload)) return payload.filter((x) => typeof x === "string");
  return [];
}

function firstErrorLine(stdout, stderr) {
  for (const text of [stderr, stdout]) {
    for (const line of String(text || "").split("\n")) {
      const clean = line.trim();
      if (clean) return clean.slice(0, 180);
    }
  }
  return "health check failed";
}

function expandHealthCmd(template, model) {
  const out = [];
  for (let i = 0; i < template.length; i++) {
    const tok = template[i];
    if (tok === "--model" && i + 1 < template.length && template[i + 1] === "{model}") {
      if (model && model !== "default") out.push("--model", model);
      i += 1;
      continue;
    }
    out.push(tok.replaceAll("{model}", model || ""));
  }
  return out;
}

async function runHealthChecks(pcfg, models, { runCmd, timeout }) {
  const healthCmd = pcfg.health_check;
  if (!healthCmd) {
    return [models.length > 0, models.length > 0 ? "ok" : "no_models_configured", models];
  }
  const template = [...healthCmd];
  const perModel = template.some((t) => t.includes("{model}"));
  if (!perModel) {
    const [code, stdout, stderr] = await runCmd(template, timeout);
    if (code === 0) return [models.length > 0, models.length > 0 ? "ok" : "no_models_configured", models];
    const combined = `${stderr}\n${stdout}`;
    const detail = firstErrorLine(stdout, stderr);
    if (AUTH_DEPRECATED_RE.test(combined)) return [false, `auth_deprecated: ${detail}`, []];
    if (AUTH_FAILED_RE.test(combined)) return [false, `auth_failed: ${detail}`, []];
    if (MODEL_UNSUPPORTED_RE.test(combined)) return [false, `model_unsupported: ${detail}`, []];
    return [false, `health_check_failed: ${detail}`, []];
  }

  const results = await Promise.all(
    models.map(async (model) => {
      const cmd = expandHealthCmd(template, model);
      const [code, stdout, stderr] = await runCmd(cmd, timeout);
      return { model, code, stdout, stderr };
    }),
  );

  const supported = [];
  let lastDetail = "";
  for (const { model, code, stdout, stderr } of results) {
    if (code === 0) {
      supported.push(model);
      continue;
    }
    const combined = `${stderr}\n${stdout}`;
    const detail = firstErrorLine(stdout, stderr);
    lastDetail = detail;
    if (AUTH_DEPRECATED_RE.test(combined)) return [false, `auth_deprecated: ${detail}`, []];
    if (AUTH_FAILED_RE.test(combined)) return [false, `auth_failed: ${detail}`, []];
  }
  if (supported.length > 0) return [true, "ok", supported];
  return [false, `model_unsupported: ${lastDetail || "no models passed health check"}`, []];
}

async function probeLiveModels(pcfg, { runCmd, fetchJson, env, timeout }) {
  if (pcfg.model_list_cmd) {
    const [code, stdout] = await runCmd([...pcfg.model_list_cmd], timeout);
    if (code === 0 && stdout.trim()) {
      try {
        const parsed = parseModelIds(JSON.parse(stdout));
        if (parsed.length) return parsed;
      } catch {
        const lines = stdout.split("\n").map((l) => l.trim()).filter(Boolean);
        if (lines.length) return lines;
      }
    }
    return null;
  }
  if (pcfg.base_url) {
    const url = `${pcfg.base_url.replace(/\/+$/, "")}/models`;
    const headers = { Accept: "application/json" };
    if (pcfg.api_key_env && env[pcfg.api_key_env]) {
      headers.Authorization = `Bearer ${env[pcfg.api_key_env]}`;
    }
    try {
      const payload = await fetchJson(url, headers, timeout);
      const ids = parseModelIds(payload);
      return ids.length ? ids : null;
    } catch {
      return null;
    }
  }
  return null;
}

async function probeSingleProvider(pcfg, { which, runCmd, fetchJson, env, timeout }) {
  if (pcfg.enabled === false) {
    return { available: false, reason: "disabled", source: "config", models: [] };
  }
  if (pcfg.binary && !which(pcfg.binary)) {
    return { available: false, reason: "binary_not_found", source: "local", models: [] };
  }
  if (pcfg.require_api_key && pcfg.api_key_env && !env[pcfg.api_key_env]) {
    return { available: false, reason: `missing_env:${pcfg.api_key_env}`, source: "local", models: [] };
  }
  const authEnvAny = pcfg.auth_env_any || [];
  const authPaths = pcfg.auth_paths || [];
  if (authEnvAny.length || authPaths.length) {
    const hasEnv = authEnvAny.some((v) => Boolean(env[v]));
    const hasPath = authPaths.some((p) => fs.existsSync(expandHome(p)));
    if (!hasEnv && !hasPath) {
      return { available: false, reason: "auth_not_configured", source: "local", models: [] };
    }
  }
  if (pcfg.auth_check) {
    const [code] = await runCmd([...pcfg.auth_check], timeout);
    if (code !== 0) {
      return { available: false, reason: "auth_failed", source: "local", models: [] };
    }
  }

  const catalogModels = [...(pcfg.models || [])];
  const hasLiveSource = Boolean(pcfg.model_list_cmd || pcfg.base_url);
  if (hasLiveSource) {
    const liveModels = await probeLiveModels(pcfg, { runCmd, fetchJson, env, timeout });
    if (liveModels !== null) {
      const liveSet = new Set(liveModels);
      const models = catalogModels.length ? catalogModels.filter((m) => liveSet.has(m)) : liveModels;
      return {
        available: models.length > 0,
        reason: models.length > 0 ? "ok" : "no_matching_models",
        source: "live",
        models,
      };
    }
    return {
      available: catalogModels.length > 0,
      reason: catalogModels.length > 0 ? "ok" : "no_models_configured",
      source: "catalog_fallback",
      models: catalogModels,
    };
  }

  const [avail, reason, verifiedModels] = await runHealthChecks(pcfg, catalogModels, { runCmd, timeout });
  return {
    available: avail,
    reason,
    source: pcfg.health_check ? "health_check" : "catalog",
    models: verifiedModels,
  };
}

export async function probeProviders(
  config,
  {
    which = defaultWhich,
    runCmd = null,
    fetchJson = defaultFetchJson,
    env = process.env,
    cachePath = null,
    now = null,
    forceRefresh = false,
  } = {},
) {
  const currentTime = now ?? Date.now() / 1000;
  const probeCfg = config?.probe || {};
  const timeout = Number(probeCfg.timeout_seconds ?? DEFAULT_TIMEOUT_SECONDS);
  const ttl = Number(probeCfg.cache_ttl_seconds ?? DEFAULT_CACHE_TTL_SECONDS);

  if (!forceRefresh && cachePath && fs.existsSync(cachePath) && ttl > 0) {
    try {
      const cached = JSON.parse(fs.readFileSync(cachePath, "utf-8"));
      if (cached && currentTime - Number(cached.probed_at || 0) < ttl && cached.providers) {
        return cached;
      }
    } catch {}
  }

  const execCmd = runCmd || defaultRunCmdAsync;
  const entries = Object.entries(config?.providers || {});
  const settled = await Promise.all(
    entries.map(async ([name, pcfg]) => [
      name,
      await probeSingleProvider(pcfg, { which, runCmd: execCmd, fetchJson, env, timeout }),
    ]),
  );

  const providersResult = {};
  for (const [name, info] of settled) {
    providersResult[name] = info;
  }

  const snapshot = { probed_at: currentTime, providers: providersResult };
  if (cachePath) {
    try {
      atomicWriteText(cachePath, JSON.stringify(snapshot, null, 2) + "\n");
    } catch {}
  }
  return snapshot;
}
