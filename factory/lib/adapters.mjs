import fs from "node:fs";
import path from "node:path";

export const REPORT_SCHEMA = {
  type: "object",
  properties: { report: { type: "string" } },
  required: ["report"],
  additionalProperties: false,
};

export function buildInvocation(providerCfg, target, { access, worktree, scratchDir }) {
  const kind = providerCfg.kind;
  const binary = providerCfg.binary || kind.split("-")[0];
  const supportsEffort = Boolean(providerCfg.supports_effort);
  const effortApplied = supportsEffort ? target.effort : "unsupported";

  if (kind === "claude-cli") {
    const permMode = access === "workspace-write" ? "acceptEdits" : "plan";
    const argv = [binary, "-p", "--output-format", "json", "--permission-mode", permMode];
    if (target.model && target.model !== "default") argv.push("--model", target.model);
    if (supportsEffort) argv.push("--effort", target.effort);
    return { kind, target, argv, cwd: worktree, effort_applied: effortApplied, result_file: null };
  }

  if (kind === "codex-cli" || kind === "openai-compat") {
    const sandbox = access === "workspace-write" ? "workspace-write" : "read-only";
    const safeModel = String(target.model || "default").replaceAll("/", "_");
    const schemaFile = path.join(scratchDir, `${target.provider}-${safeModel}-schema.json`);
    const resultFile = path.join(scratchDir, `${target.provider}-${safeModel}-result.json`);
    fs.writeFileSync(schemaFile, JSON.stringify(REPORT_SCHEMA), "utf-8");
    const argv = [
      binary, "-a", "never", "exec", "--ephemeral", "--json",
      "--sandbox", sandbox, "--cd", String(worktree),
      "--output-schema", schemaFile, "-o", resultFile,
    ];
    if (target.model && target.model !== "default") argv.push("--model", target.model);
    if (supportsEffort) argv.push("-c", `model_reasoning_effort="${target.effort}"`);
    if (kind === "openai-compat") {
      const baseUrl = providerCfg.base_url || "";
      const apiKeyEnv = providerCfg.api_key_env || "OPENAI_API_KEY";
      const providerId = target.provider.replace(/[^a-zA-Z0-9_]/g, "_");
      argv.push(
        "-c", `model_provider="${providerId}"`,
        "-c", `model_providers.${providerId}.name="${providerId}"`,
        "-c", `model_providers.${providerId}.base_url="${baseUrl}"`,
        "-c", `model_providers.${providerId}.env_key="${apiKeyEnv}"`,
      );
    }
    argv.push("-");
    return { kind, target, argv, cwd: worktree, effort_applied: effortApplied, result_file: resultFile };
  }

  if (kind === "gemini-cli") {
    const argv = [binary, "--output-format", "json"];
    if (target.model && target.model !== "default") argv.push("--model", target.model);
    argv.push("--approval-mode", access === "workspace-write" ? "yolo" : "plan");
    if (supportsEffort) argv.push("--thinking-level", target.effort);
    return { kind, target, argv, cwd: worktree, effort_applied: effortApplied, result_file: null };
  }

  throw new Error(`unsupported provider kind ${JSON.stringify(kind)}`);
}

function extractCodexEvents(stdout) {
  const events = [];
  for (const raw of (stdout || "").split("\n")) {
    const line = raw.trim();
    if (!line.startsWith("{")) continue;
    try {
      const obj = JSON.parse(line);
      if (obj && typeof obj === "object") events.push(obj);
    } catch {}
  }
  return events;
}

export function parseInvocationResult(invocation, exitCode, stdout, stderr) {
  if (invocation.kind === "codex-cli" || invocation.kind === "openai-compat") {
    const events = extractCodexEvents(stdout);
    let usage = null;
    for (const ev of events) {
      if (ev.type === "turn.completed" && ev.usage && typeof ev.usage === "object") {
        const cached = Number(ev.usage.cached_input_tokens || 0);
        usage = {
          input_tokens: Math.max(0, Number(ev.usage.input_tokens || 0) - cached),
          cache_read_tokens: cached,
          cache_write_tokens: 0,
          output_tokens: Number(ev.usage.output_tokens || 0),
        };
      }
    }
    if (exitCode !== 0) {
      const detail = (stderr || "").trim() || (stdout || "").trim() || "codex exited non-zero";
      return { ok: false, report: null, usage, error_detail: detail };
    }
    let report = null;
    if (invocation.result_file && fs.existsSync(invocation.result_file)) {
      const raw = fs.readFileSync(invocation.result_file, "utf-8").trim();
      try {
        const parsed = JSON.parse(raw);
        if (typeof parsed?.report === "string") report = parsed.report;
      } catch {
        report = raw || null;
      }
    }
    if (!report) {
      for (const ev of [...events].reverse()) {
        const text = ev?.item?.text || ev?.message;
        if (typeof text === "string" && text.trim()) {
          report = text.trim();
          break;
        }
      }
    }
    if (!report) return { ok: false, report: null, usage, error_detail: "empty codex output" };
    return { ok: true, report, usage, error_detail: "" };
  }

  if (invocation.kind === "claude-cli") {
    if (exitCode !== 0) {
      return { ok: false, report: null, usage: null, error_detail: (stderr || "").trim() || (stdout || "").trim() || "claude failed" };
    }
    let usage = null;
    let report = null;
    try {
      const payload = JSON.parse(stdout);
      if (payload && typeof payload === "object") {
        if (payload.is_error) {
          return { ok: false, report: null, usage: null, error_detail: String(payload.result || stderr.trim() || "claude returned error") };
        }
        if (typeof payload.result === "string") report = payload.result;
        if (payload.usage && typeof payload.usage === "object") {
          usage = {
            input_tokens: Number(payload.usage.input_tokens || 0),
            cache_read_tokens: Number(payload.usage.cache_read_input_tokens || 0),
            cache_write_tokens: Number(payload.usage.cache_creation_input_tokens || 0),
            output_tokens: Number(payload.usage.output_tokens || 0),
          };
        }
      }
    } catch {
      report = (stdout || "").trim() || null;
    }
    if (!report) return { ok: false, report: null, usage, error_detail: "empty claude output" };
    return { ok: true, report, usage, error_detail: "" };
  }

  if (invocation.kind === "gemini-cli") {
    if (exitCode !== 0) {
      return { ok: false, report: null, usage: null, error_detail: (stderr || "").trim() || (stdout || "").trim() || "gemini failed" };
    }
    let usage = null;
    let report = null;
    try {
      const payload = JSON.parse(stdout);
      if (payload && typeof payload === "object") {
        const rawResp = payload.response || payload.result;
        if (typeof rawResp === "string") report = rawResp;
        const models = payload?.stats?.models;
        if (models && typeof models === "object") {
          let inp = 0, out = 0, cached = 0;
          for (const mstats of Object.values(models)) {
            const t = mstats?.tokens || {};
            inp += Number(t.prompt || 0);
            out += Number(t.candidates || 0);
            cached += Number(t.cached || 0);
          }
          usage = { input_tokens: Math.max(0, inp - cached), cache_read_tokens: cached, cache_write_tokens: 0, output_tokens: out };
        }
      }
    } catch {
      report = (stdout || "").trim() || null;
    }
    if (!report) return { ok: false, report: null, usage, error_detail: "empty gemini output" };
    return { ok: true, report, usage, error_detail: "" };
  }

  throw new Error(`unsupported provider kind ${JSON.stringify(invocation.kind)}`);
}

const ERROR_PATTERNS = [
  ["provider_rate_limit", /\b429\b|rate[\s_-]*limit|too many requests|resource[\s_-]*exhausted/i],
  ["provider_quota", /insufficient[\s_-]*quota|quota[\s_-]*exceeded|billing|credit balance/i],
  ["provider_auth_deprecated", /no longer supported|please migrate to|GOOGLE_CLOUD_PROJECT/i],
  ["provider_model_unsupported", /not supported when using codex|model.*not supported|unsupported model|model_not_found|does not exist/i],
  ["provider_auth", /\b401\b|\b403\b|unauthorized|invalid[\s_-]*api[\s_-]*key|not logged in|authentication failed/i],
  ["provider_timeout", /timed[\s_-]*out|timeout|deadline[\s_-]*exceeded/i],
  ["provider_outage", /\b50[0234]\b|overloaded|service unavailable|connection refused|econnrefused|network error/i],
];

export function classifyError(exitCode, stdout, stderr, { detail = "", invalidReport = false } = {}) {
  if (invalidReport) return ["task_invalid_report", false];
  if (exitCode === 124) return ["provider_timeout", true];
  const haystack = [detail, stderr, stdout].filter(Boolean).join("\n");
  for (const [label, pattern] of ERROR_PATTERNS) {
    if (pattern.test(haystack)) return [label, true];
  }
  if (exitCode !== 0) return ["provider_cli_crash", true];
  return ["task_error", false];
}
