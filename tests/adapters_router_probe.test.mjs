import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { buildInvocation, classifyError, parseInvocationResult } from "../factory/lib/adapters.mjs";
import { probeProviders } from "../factory/lib/probe.mjs";
import { resolveStage, RoutingError } from "../factory/lib/router.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CONFIG = JSON.parse(fs.readFileSync(path.join(REPO, "factory", "config.json"), "utf-8"));

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-test-"));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("adapters: buildInvocation handles all providers and omits --model for default", () => {
  withTempDir((tmp) => {
    const claude = buildInvocation(CONFIG.providers.claude, { provider: "claude", model: "claude-sonnet-5-5", effort: "medium", tier: "standard" }, { access: "read-only", worktree: tmp, scratchDir: tmp });
    assert.ok(claude.argv.includes("--model"));
    assert.ok(claude.argv.includes("--effort"));

    const codexDefault = buildInvocation(CONFIG.providers.codex, { provider: "codex", model: "default", effort: "medium", tier: "standard" }, { access: "read-only", worktree: tmp, scratchDir: tmp });
    assert.ok(!codexDefault.argv.includes("--model"));
    assert.ok(codexDefault.argv.includes("exec"));

    const gemini = buildInvocation(CONFIG.providers.gemini, { provider: "gemini", model: "gemini-2.5-pro", effort: "high", tier: "frontier" }, { access: "workspace-write", worktree: tmp, scratchDir: tmp });
    assert.ok(gemini.argv.includes("yolo"));
    assert.equal(gemini.effort_applied, "unsupported");

    const agy = buildInvocation(CONFIG.providers.antigravity, { provider: "antigravity", model: "gemini-4-neon-medium", effort: "medium", tier: "standard" }, { access: "workspace-write", worktree: tmp, scratchDir: tmp });
    assert.equal(agy.prompt_flag, "-p");
    assert.ok(agy.argv.includes("--mode") && agy.argv.includes("auto"));
    assert.ok(agy.argv.includes("--model") && agy.argv.includes("gemini-4-neon-medium"));
    assert.ok(!agy.argv.includes("--effort"), "suffixed agy model must not pass redundant/conflicting --effort");
    assert.equal(agy.effort_applied, "medium");

    // Conflicting effort override adapts model suffix when target variant exists in config
    const agyAdapted = buildInvocation(CONFIG.providers.antigravity, { provider: "antigravity", model: "gemini-4-neon-high", effort: "low", tier: "frontier" }, { access: "read-only", worktree: tmp, scratchDir: tmp });
    assert.equal(agyAdapted.target.model, "gemini-4-neon-low");
    assert.ok(agyAdapted.argv.includes("--mode") && agyAdapted.argv.includes("plan"));
    assert.ok(agyAdapted.argv.includes("--dangerously-skip-permissions"), "read-only agy must pass --dangerously-skip-permissions for headless mode");
    assert.ok(agyAdapted.argv.includes("gemini-4-neon-low"));
    assert.ok(!agyAdapted.argv.includes("--effort"));
    assert.equal(agyAdapted.effort_applied, "low");

    // When adapted variant doesn't exist, keeps model and strips conflicting --effort
    const agyStripped = buildInvocation(CONFIG.providers.antigravity, { provider: "antigravity", model: "claude-sonnet-5-5-medium", effort: "low", tier: "standard" }, { access: "read-only", worktree: tmp, scratchDir: tmp });
    assert.equal(agyStripped.target.model, "claude-sonnet-5-5-medium");
    assert.ok(!agyStripped.argv.includes("--effort"));
    assert.equal(agyStripped.effort_applied, "medium");
  });
});

test("adapters: parseInvocationResult parses Claude and Codex outputs and usage", () => {
  withTempDir((tmp) => {
    const claudeInv = buildInvocation(CONFIG.providers.claude, { provider: "claude", model: "claude-sonnet-5-5", effort: "medium", tier: "standard" }, { access: "read-only", worktree: tmp, scratchDir: tmp });
    const cParsed = parseInvocationResult(claudeInv, 0, JSON.stringify({ result: "# Ok\n\n## Summary\n- good", usage: { input_tokens: 100, output_tokens: 50 } }), "");
    assert.equal(cParsed.ok, true);
    assert.equal(cParsed.usage.input_tokens, 100);

    const codexInv = buildInvocation(CONFIG.providers.codex, { provider: "codex", model: "default", effort: "medium", tier: "standard" }, { access: "read-only", worktree: tmp, scratchDir: tmp });
    fs.writeFileSync(codexInv.result_file, JSON.stringify({ report: "# Codex\n\n## Summary\n- ok" }), "utf-8");
    const xParsed = parseInvocationResult(codexInv, 0, JSON.stringify({ type: "turn.completed", usage: { input_tokens: 200, cached_input_tokens: 40, output_tokens: 80 } }) + "\n", "");
    assert.equal(xParsed.ok, true);
    assert.equal(xParsed.usage.input_tokens, 160);
    assert.equal(xParsed.usage.cache_read_tokens, 40);

    const agyInv = buildInvocation(CONFIG.providers.antigravity, { provider: "antigravity", model: "gemini-4-neon-medium", effort: "medium", tier: "standard" }, { access: "read-only", worktree: tmp, scratchDir: tmp });
    const agyOut = JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "# AGY\n\n## Summary\n- ok", usage: { input_tokens: 500, output_tokens: 75, cache_read_tokens: 100 } } }) + "\n";
    const aParsed = parseInvocationResult(agyInv, 0, agyOut, "");
    assert.equal(aParsed.ok, true);
    assert.equal(aParsed.report, "# AGY\n\n## Summary\n- ok");
    assert.equal(aParsed.usage.input_tokens, 500);
    assert.equal(aParsed.usage.output_tokens, 75);

    const agyPermDenied = parseInvocationResult(
      agyInv,
      0,
      JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "" } }) + "\n",
      "jetski: no output produced — a tool required the \"command\" permission that headless mode cannot prompt for, so it was auto-denied.",
    );
    assert.equal(agyPermDenied.ok, false);
    assert.ok(agyPermDenied.error_detail.startsWith("empty agy output: "));
    assert.ok(agyPermDenied.error_detail.includes("auto-denied"));
  });
});

test("adapters: classifyError distinguishes provider errors including model_unsupported and auth_deprecated", () => {
  assert.deepEqual(classifyError(1, "", "Error 429: rate limit exceeded"), ["provider_rate_limit", true]);
  assert.deepEqual(classifyError(1, "", "401 Unauthorized: invalid API key"), ["provider_auth", true]);
  assert.deepEqual(classifyError(124, "", "timed out"), ["provider_timeout", true]);
  assert.deepEqual(classifyError(0, "", "", { invalidReport: true }), ["task_invalid_report", false]);
  assert.deepEqual(
    classifyError(1, "", "The 'gpt-5.4' model is not supported when using Codex with a ChatGPT account."),
    ["provider_model_unsupported", true],
  );
  assert.deepEqual(
    classifyError(1, "", "This client is no longer supported for Gemini Code Assist for individuals."),
    ["provider_auth_deprecated", true],
  );
  assert.deepEqual(
    classifyError(0, "stream says file does not exist and 429", "jetski: no output produced — a tool required the \"command\" permission that headless mode cannot prompt for, so it was auto-denied.", { detail: "empty agy output" }),
    ["provider_permission_denied", true],
  );
  assert.deepEqual(
    classifyError(0, "stream says file does not exist and 429", "", { detail: "empty agy output" }),
    ["provider_empty_output", true],
  );
  assert.deepEqual(
    classifyError(0, "stream says file does not exist", "", { detail: "empty codex output" }),
    ["provider_empty_output", true],
  );
  assert.deepEqual(
    classifyError(3, "", "Third-party quota reached. Please switch to Gemini models. Resets in 71h13m26s."),
    ["provider_quota", true],
  );
  assert.deepEqual(
    classifyError(1, "", "The model 'foo' does not exist"),
    ["provider_model_unsupported", true],
  );
  assert.deepEqual(
    classifyError(0, "file foo.txt does not exist", "", { detail: "unexpected non-provider failure" }),
    ["task_error", false],
  );
});

test("router: separates complexity/risk, shifts profiles, escalates builder retries, and filters unhealthy", () => {
  const avail = {
    providers: {
      claude: { available: true, models: ["claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5"] },
      codex: { available: true, models: ["default"] },
    },
  };
  const bLow = resolveStage(CONFIG, avail, "builder", { complexity: "low", risk: "high", roundNum: 1 });
  assert.equal(bLow.tier, "fast");
  const rHigh = resolveStage(CONFIG, avail, "reviewer-code", { complexity: "low", risk: "high", roundNum: 1 });
  assert.equal(rHigh.tier, "frontier");

  const bRetry = resolveStage(CONFIG, avail, "builder", { complexity: "low", risk: "low", roundNum: 3 });
  assert.equal(bRetry.escalated, true);
  assert.equal(bRetry.tier, "standard");

  const unhealthy = new Set(["claude::claude-haiku-5-5"]);
  const filtered = resolveStage(CONFIG, avail, "builder", { complexity: "low", unhealthy });
  assert.equal(filtered.selected.provider, "codex");
  assert.equal(filtered.selected.model, "default");

  assert.throws(() => resolveStage(CONFIG, { providers: {} }, "builder"), RoutingError);
});

test("probe: health_check filters unsupported Codex models, flags deprecated Gemini auth, and caches within TTL", async () => {
  const cfg = {
    providers: {
      codex: {
        kind: "codex-cli",
        binary: "codex",
        health_check: ["codex", "-a", "never", "exec", "--ephemeral", "--model", "{model}", "Reply with OK"],
        models: ["default", "gpt-5.4", "gpt-5.4-mini"],
      },
      gemini: {
        kind: "gemini-cli",
        binary: "gemini",
        health_check: ["gemini", "-p", "Reply with OK", "--output-format", "json"],
        models: ["gemini-2.5-pro"],
      },
      "openai-compat": {
        kind: "openai-compat",
        binary: "codex",
        base_url: "http://localhost:11434/v1",
        models: ["qwen3-coder", "llama3.3"],
      },
    },
    probe: { timeout_seconds: 5, cache_ttl_seconds: 300 },
  };
  let fetchCalls = 0;
  const fakeFetch = async () => {
    fetchCalls += 1;
    return { data: [{ id: "qwen3-coder" }] };
  };
  const fakeRun = (argv) => {
    if (argv[0] === "codex") {
      if (argv.includes("--model")) {
        const m = argv[argv.indexOf("--model") + 1];
        return [1, "", `The '${m}' model is not supported when using Codex with a ChatGPT account.`];
      }
      return [0, "OK", ""];
    }
    if (argv[0] === "gemini") {
      return [1, "", "This client is no longer supported for Gemini Code Assist for individuals."];
    }
    return [0, "", ""];
  };

  await withTempDir(async (tmp) => {
    const cachePath = path.join(tmp, "probe-cache.json");
    const snap = await probeProviders(cfg, { which: (n) => `/usr/bin/${n}`, runCmd: fakeRun, fetchJson: fakeFetch, env: {}, cachePath, now: 1000 });
    assert.equal(snap.providers.codex.available, true);
    assert.deepEqual(snap.providers.codex.models, ["default"]);
    assert.equal(snap.providers.codex.source, "health_check");
    assert.equal(snap.providers.gemini.available, false);
    assert.ok(snap.providers.gemini.reason.startsWith("auth_deprecated:"));
    assert.deepEqual(snap.providers["openai-compat"].models, ["qwen3-coder"]);
    assert.equal(fetchCalls, 1);

    // Cached within TTL
    await probeProviders(cfg, { which: (n) => `/usr/bin/${n}`, runCmd: fakeRun, fetchJson: fakeFetch, env: {}, cachePath, now: 1100 });
    assert.equal(fetchCalls, 1);
  });
});
