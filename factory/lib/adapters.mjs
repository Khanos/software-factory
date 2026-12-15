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
      binary, "-a", "never", "-c", 'approval_policy="never"', "exec", "--ephemeral", "--json",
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

  if (kind === "agy-cli") {
    const argv = [binary, "--output-format", "stream-json"];
    if (access === "workspace-write") argv.push("--mode", "auto", "--dangerously-skip-permissions");
    else argv.push("--mode", "plan", "--dangerously-skip-permissions");
    let chosenModel = target.model;
    let agyEffortApplied = effortApplied;
    const suffixMatch = chosenModel && chosenModel !== "default"
      ? String(chosenModel).match(/^(.*)-(none|low|medium|high|xhigh|max)$/)
      : null;
    if (suffixMatch) {
      const [, base, modelEffort] = suffixMatch;
      const configuredModels = Array.isArray(providerCfg.models) ? providerCfg.models : [];
      if (supportsEffort && target.effort && target.effort !== modelEffort) {
        const adapted = `${base}-${target.effort}`;
        if (configuredModels.includes(adapted)) {
          chosenModel = adapted;
          agyEffortApplied = target.effort;
        } else {
          agyEffortApplied = modelEffort;
        }
      } else {
        agyEffortApplied = modelEffort;
      }
      argv.push("--model", chosenModel);
      // Do NOT pass --effort when the model ID already encodes an effort suffix (avoids agy conflict crash).
    } else {
      if (chosenModel && chosenModel !== "default") argv.push("--model", chosenModel);
      if (supportsEffort && target.effort) argv.push("--effort", target.effort);
    }
    return {
      kind,
      target: { ...target, model: chosenModel },
      argv,
      cwd: worktree,
      effort_applied: agyEffortApplied,
      result_file: null,
      prompt_flag: "-p",
    };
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

function emptyOutputError(providerLabel, stderr, usage) {
  const errTail = String(stderr || "").trim();
  const base = `empty ${providerLabel} output`;
  const detail = errTail ? `${base}: ${errTail.slice(-500)}` : base;
  return { ok: false, report: null, usage, error_detail: detail };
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
      let errMsg = "";
      for (const ev of events) {
        if (ev.type === "error" || ev.error) {
          errMsg = String(ev.message || ev.error?.message || (typeof ev.error === "string" ? ev.error : "") || "").trim() || errMsg;
        }
      }
      const rawFallback = (stderr || "").trim() || (stdout || "").trim();
      const detail = errMsg || (rawFallback.length > 600 ? rawFallback.slice(-600) : rawFallback) || "codex exited non-zero";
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
    if (!report) return emptyOutputError("codex", stderr, usage);
    return { ok: true, report, usage, error_detail: "" };
  }

  if (invocation.kind === "claude-cli") {
    if (exitCode !== 0) {
      return { ok: false, report: null, usage: null, error_detail: (stderr || "").trim() || (stdout || "").trim() || "claude failed" };
    }
    let usage = null;
    let report = null;
    const extractClaudePayload = (payload) => {
      if (!payload || typeof payload !== "object") return null;
      if (payload.is_error) {
        return { error: String(payload.result || stderr.trim() || "claude returned error") };
      }
      const out = { report: null, usage: null };
      if (typeof payload.result === "string") out.report = payload.result;
      if (payload.usage && typeof payload.usage === "object") {
        out.usage = {
          input_tokens: Number(payload.usage.input_tokens || 0),
          cache_read_tokens: Number(payload.usage.cache_read_input_tokens || 0),
          cache_write_tokens: Number(payload.usage.cache_creation_input_tokens || 0),
          output_tokens: Number(payload.usage.output_tokens || 0),
        };
      }
      return out;
    };
    try {
      const payload = JSON.parse(stdout);
      const res = extractClaudePayload(payload);
      if (res?.error) return { ok: false, report: null, usage: null, error_detail: res.error };
      if (res) {
        report = res.report;
        usage = res.usage;
      }
    } catch {
      // Support stream-json JSONL output (pick the final type === "result" line)
      const events = extractCodexEvents(stdout);
      const resultEv = [...events].reverse().find((ev) => ev.type === "result");
      if (resultEv) {
        const res = extractClaudePayload(resultEv);
        if (res?.error) return { ok: false, report: null, usage: null, error_detail: res.error };
        if (res) {
          report = res.report;
          usage = res.usage;
        }
      } else {
        report = (stdout || "").trim() || null;
      }
    }
    if (!report) return emptyOutputError("claude", stderr, usage);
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
    if (!report) return emptyOutputError("gemini", stderr, usage);
    return { ok: true, report, usage, error_detail: "" };
  }

  if (invocation.kind === "agy-cli") {
    let resultObj = null;
    const deltas = [];
    for (const raw of (stdout || "").split("\n")) {
      const line = raw.trim();
      if (!line.startsWith("{")) continue;
      let ev;
      try { ev = JSON.parse(line); } catch { continue; }
      if (ev.event === "result" && ev.result && typeof ev.result === "object") {
        resultObj = ev.result;
      } else if (ev.event === "step_update" && ev.step_update?.step_type === "agent_response" && typeof ev.step_update.text_delta === "string") {
        deltas.push(ev.step_update.text_delta);
      }
    }
    const usage = resultObj?.usage
      ? {
          input_tokens: Number(resultObj.usage.input_tokens || 0),
          output_tokens: Number(resultObj.usage.output_tokens || 0),
          cache_read_tokens: Number(resultObj.usage.cache_read_tokens || 0),
          cache_write_tokens: 0,
        }
      : null;
    if (resultObj?.status === "ERROR") {
      return { ok: false, report: null, usage, error_detail: resultObj.error || stderr.trim() || "agy error" };
    }
    if (exitCode !== 0) {
      return { ok: false, report: null, usage, error_detail: resultObj?.error || stderr.trim() || stdout.trim() || `exit ${exitCode}` };
    }
    const report = String(resultObj?.response || deltas.join("") || "").trim();
    if (!report) return emptyOutputError("agy", stderr, usage);
    return { ok: true, report, usage, error_detail: "" };
  }

  throw new Error(`unsupported provider kind ${JSON.stringify(invocation.kind)}`);
}

const ERROR_PATTERNS = [
  ["provider_rate_limit", /\b429\b|rate[\s_-]*limit|too many requests|resource[\s_-]*exhausted/i],
  ["provider_quota", /insufficient[\s_-]*quota|quota[\s_-]*exceeded|quota[\s_-]*reached|usage[\s_-]*limit|hit your[\w\s]*limit|purchase more credits|billing|credit balance/i],
  ["provider_auth_deprecated", /no longer supported|please migrate to|GOOGLE_CLOUD_PROJECT/i],
  ["provider_model_unsupported", /not supported when using codex|model.*not supported|unsupported model|model_not_found|model[^.\n]*does not exist/i],
  ["provider_auth", /\b401\b|\b403\b|unauthorized|invalid[\s_-]*api[\s_-]*key|not logged in|authentication failed/i],
  ["provider_timeout", /timed[\s_-]*out|timeout|deadline[\s_-]*exceeded/i],
  ["provider_outage", /\b50[0234]\b|overloaded|service unavailable|connection refused|econnrefused|network error/i],
  ["provider_permission_denied", /no output produced.*permission|headless mode cannot prompt|permission.*auto-denied|auto-denied.*permission/i],
  ["provider_empty_output", /\bempty (?:agy|codex|claude|gemini) output\b/i],
];

export function extractRetryHint(text) {
  const s = String(text || "");
  const m = s.match(/(?:try again (?:at|in|after)\s+[^.\n]+|resets?\s+(?:at|in)\s+[^.\n]+)/i);
  return m ? m[0].trim() : "";
}

export function classifyError(exitCode, stdout, stderr, { detail = "", invalidReport = false } = {}) {
  if (invalidReport) return ["task_invalid_report", false];
  if (exitCode === 124) return ["provider_timeout", true];
  const primary = [detail, stderr].filter(Boolean).join("\n");
  for (const [label, pattern] of ERROR_PATTERNS) {
    if (pattern.test(primary)) return [label, true];
  }
  const outText = String(stdout || "");
  if (outText) {
    for (const [label, pattern] of ERROR_PATTERNS) {
      if (pattern.test(outText)) return [label, true];
    }
  }
  if (exitCode !== 0) return ["provider_cli_crash", true];
  return ["task_error", false];
}

export function summarizeStreamLine(kind, stream, rawLine) {
  const line = String(rawLine ?? "").replace(/\r$/, "");
  if (!line.trim()) return null;
  if (stream === "stderr") return line;
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return line;

  let obj;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return line;
  }
  if (!obj || typeof obj !== "object") return null;

  if (kind === "codex-cli" || kind === "openai-compat") {
    if (obj.type === "item.started" && obj.item?.type === "command_execution" && obj.item.command) {
      return `$ ${obj.item.command}`;
    }
    if (obj.type === "item.completed" && obj.item) {
      const it = obj.item;
      if (it.type === "command_execution") {
        const code = it.exit_code != null ? ` (exit ${it.exit_code})` : "";
        return it.command ? `$ ${it.command}${code}` : null;
      }
      if (it.type === "agent_message" && it.text) {
        const rawText = String(it.text).trim();
        if (rawText.startsWith("{")) {
          try {
            const parsed = JSON.parse(rawText);
            if (typeof parsed?.report === "string") {
              const firstLine = parsed.report.split("\n").find((l) => l.trim()) || "report";
              return `report ready: ${firstLine.replace(/^#+\s*/, "").slice(0, 160)}`;
            }
          } catch {}
        }
        return rawText.split("\n")[0].slice(0, 220);
      }
      if (it.type === "reasoning" && it.text) {
        return `[thinking] ${String(it.text).split("\n")[0].slice(0, 180)}`;
      }
      if (it.type === "file_change" && Array.isArray(it.changes)) {
        return `edited: ${it.changes.map((c) => c.path || c).join(", ").slice(0, 200)}`;
      }
    }
    if (obj.type === "turn.completed" && obj.usage) {
      return `tokens: in=${obj.usage.input_tokens || 0} out=${obj.usage.output_tokens || 0}`;
    }
    if (obj.type === "error" || obj.error) {
      return `error: ${obj.message || obj.error?.message || JSON.stringify(obj.error)}`;
    }
    return null;
  }

  if (kind === "agy-cli") {
    if (obj.event === "result" && obj.result) {
      if (obj.result.status === "ERROR") return `error: ${obj.result.error || "agy failed"}`;
      const u = obj.result.usage;
      const firstHeading = String(obj.result.response || "").split("\n").find((l) => l.trim().startsWith("#")) || "";
      const head = firstHeading ? `report ready: ${firstHeading.replace(/^#+\s*/, "").trim()}` : "report ready";
      return u ? `${head} (tokens: in=${u.input_tokens || 0} out=${u.output_tokens || 0})` : head;
    }
    if (obj.event === "step_update" && obj.step_update) {
      const su = obj.step_update;
      if (su.tool_name || su.step_type === "tool_call") {
        const name = su.tool_name || su.name || "tool";
        const detail = su.command || su.path || su.file_path || "";
        return detail ? `tool: ${name} (${String(detail).slice(0, 140)})` : `tool: ${name}`;
      }
      if (su.step_type === "thinking" && su.text_delta && su.state === "DONE") {
        return `[thinking] ${String(su.text_delta).replace(/\s+/g, " ").trim().slice(0, 220)}`;
      }
      return null;
    }
    return null;
  }

  if (kind === "claude-cli") {
    if (obj.type === "assistant" && Array.isArray(obj.message?.content)) {
      const parts = [];
      for (const blk of obj.message.content) {
        if (blk.type === "tool_use" && blk.name) {
          const cmd = blk.input?.command || blk.input?.file_path || blk.input?.pattern || "";
          parts.push(`tool: ${blk.name}${cmd ? ` (${String(cmd).slice(0, 120)})` : ""}`);
        } else if (blk.type === "text" && blk.text) {
          parts.push(String(blk.text).split("\n")[0].slice(0, 180));
        }
      }
      return parts.length ? parts.join(" · ") : null;
    }
    if (obj.type === "result") {
      const u = obj.usage || {};
      return `completed (in=${u.input_tokens || 0} out=${u.output_tokens || 0})`;
    }
    return null;
  }

  return null;
}
