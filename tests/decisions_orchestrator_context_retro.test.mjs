import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { ensureRepoContext, ensureReposContext } from "../factory/lib/context.mjs";
import { extractArtifactBlock, extractDecisionsBlock, stripDecisionsBlock } from "../factory/lib/decisions.mjs";
import { readRoutingEvents } from "../factory/lib/logging.mjs";
import { buildStagePrompt, executeStage, executeStageAsync, FactoryError, validateReport } from "../factory/lib/orchestrator.mjs";
import { appendUniqueLessons, applyRetroOutputs, shouldRunRetro } from "../factory/lib/retro.mjs";
import { resolveStage } from "../factory/lib/router.mjs";
import { saveSettings } from "../factory/lib/settings.mjs";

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

const VALID_DECISIONS = JSON.stringify({
  done: false,
  terms: [{ term: "grill stage", def: "Pre-spec design interview.", avoid: ["Q&A"] }],
  questions: [
    {
      id: "q1",
      round: 1,
      deps: [],
      durable: true,
      title: "Pick storage",
      body: "Choose format.",
      level: "careful",
      levelReason: "high stakes, close call",
      options: [
        { k: "A", text: "JSON", ratings: { ux: "good", correct: "good", risk: "good", cost: "good" } },
        { k: "B", text: "SQLite", ratings: { ux: "mixed", correct: "good", risk: "mixed", cost: "good" } },
      ],
      rec: { option: "A", why: "Simple." },
    },
  ],
});

test("decisions: validateReport parses/strips json decisions, rejects invalid yours ratings, supports visualizer/explore", () => {
  const report = `# Grill round 1\n\n## Summary\n- Asked q1\n\nNotes.\n\n\`\`\`json decisions\n${VALID_DECISIONS}\n\`\`\`\n`;
  const validated = validateReport("grill", report, CONFIG);
  assert.equal(extractDecisionsBlock(validated).questions[0].id, "q1");
  const stripped = stripDecisionsBlock(validated);
  assert.ok(!stripped.includes("```json decisions"));
  assert.ok(stripped.includes("Notes."));

  const badYours = `# Grill\n\n## Summary\n- ok\n\n\`\`\`json decisions\n${JSON.stringify({
    questions: [{ id: "q1", title: "Name?", level: "yours", levelReason: "taste", options: [{ k: "A", text: "X", ratings: { ux: "good" } }], rec: { option: "A", why: "Short." } }],
  })}\n\`\`\`\n`;
  assert.throws(() => validateReport("grill", badYours, CONFIG), FactoryError);

  assert.ok(validateReport("visualizer", "# Visual v1\n\n## Summary\n- ok\n\n```html visual\n<!doctype html><html></html>\n```\n", CONFIG).includes("<!doctype html>"));
  assert.throws(() => validateReport("visualizer", "# Visual v1\n\n## Summary\n- missing\n", CONFIG), FactoryError);
  assert.ok(validateReport("explore", '# Explore\n\n## Summary\n- ok\n\n```json explore\n{"q":"q1","mode":"explore","rows":[{"option":"A","pros":["fast"],"cons":["none"]}]}\n```\n', CONFIG));
});

test("orchestrator: executeStage uses target_repos[0] before worktree, injects .repo-context.md, and handles fallback", () => {
  withTempDir((tmp) => {
    const jobsDir = path.join(tmp, "jobs");
    const jobDir = path.join(jobsDir, "001-ctx");
    const targetRepo = path.join(tmp, "my-app");
    fs.mkdirSync(jobDir, { recursive: true });
    fs.mkdirSync(targetRepo, { recursive: true });
    const ctxFile = path.join(jobsDir, ".repo-context.md");
    fs.writeFileSync(ctxFile, "# Map\n", "utf-8");

    const job = {
      id: "001-ctx",
      issue: null,
      pr: null,
      branch: "factory/001-ctx",
      worktree: null,
      target_repos: [{ name: "my-app", path: targetRepo, base_branch: "main" }],
      round: 0,
      intake: { complexity: "high", risk: "high", surfaces: [] },
    };

    const prompt = buildStagePrompt(REPO, CONFIG, job, jobDir, "grill", "grill.md", "Body");
    assert.ok(prompt.includes(`Repo context: ${ctxFile}.`));
    const builderPrompt = buildStagePrompt(REPO, CONFIG, job, jobDir, "builder", "build.md", "Body");
    assert.ok(!builderPrompt.includes("Repo context:"));

    const seenCwds = [];
    const avail = { providers: { claude: { available: true, models: ["claude-opus-5-5"] } } };
    const [out, target] = executeStage({
      repo: REPO,
      config: CONFIG,
      availability: avail,
      job,
      jobDir,
      role: "grill",
      outputFile: "grill.md",
      execFn: (inv) => {
        seenCwds.push(inv.cwd);
        return [0, JSON.stringify({ result: `# Grill\n\n## Summary\n- ok\n\n\`\`\`json decisions\n${VALID_DECISIONS}\n\`\`\`\n` }), ""];
      },
    });
    assert.ok(out.includes("```json decisions"));
    assert.equal(target.tier, "frontier");
    assert.deepEqual(seenCwds, [targetRepo]);
  });
});

test("context: index.sh exits 0, hash-gates single and multi-repo indexing, and extracts investigation/plan blocks", () => {
  withTempDir((tmp) => {
    const out = path.join(tmp, ".repo-context.md");
    const res = spawnSync("bash", [path.join(REPO, "factory", "index.sh")], {
      cwd: REPO,
      env: { ...process.env, FACTORY_CONTEXT_OUT: out },
      encoding: "utf-8",
    });
    assert.equal(res.status, 0, res.stderr);
    assert.ok(fs.readFileSync(out, "utf-8").includes("# Repository Context Map"));

    const jobsDir = path.join(tmp, "jobs");
    fs.mkdirSync(jobsDir);
    let sha = "aaa1111";
    const calls = [];
    const r1 = ensureRepoContext(REPO, jobsDir, CONFIG, {
      gitFn: () => [0, sha, ""],
      runIndexFn: (_s, _r, o) => { calls.push(sha); fs.writeFileSync(o, `# ${sha}\n`); return [0, "", ""]; },
    });
    assert.equal(r1.indexed, true);
    const r2 = ensureRepoContext(REPO, jobsDir, CONFIG, {
      gitFn: () => [0, sha, ""],
      runIndexFn: (_s, _r, o) => { calls.push(sha); fs.writeFileSync(o, `# ${sha}\n`); return [0, "", ""]; },
    });
    assert.equal(r2.skipped, true);
    assert.deepEqual(calls, ["aaa1111"]);

    const multi = ensureReposContext(
      [{ name: "api", path: path.join(tmp, "api"), base_branch: "main" }, { name: "web", path: path.join(tmp, "web"), base_branch: "main" }],
      jobsDir,
      CONFIG,
      {
        factoryHome: REPO,
        gitFn: (rp) => [0, `sha-${path.basename(rp)}`, ""],
        runIndexFn: (_s, rp, o) => { fs.writeFileSync(o, `# Map ${path.basename(rp)}\n`); return [0, "", ""]; },
      },
    );
    assert.equal(multi.every((x) => x.indexed), true);
    assert.ok(fs.readFileSync(path.join(jobsDir, ".repo-context.md"), "utf-8").includes("Repository: api"));

    const md = "# Spec\n\n## Summary\n- ok\n\n```markdown investigation\n- file A\n```\n\n```markdown plan\n- [ ] step 1\n```\n";
    assert.ok(extractArtifactBlock(md, "investigation").includes("file A"));
    assert.ok(extractArtifactBlock(md, "plan").includes("- [ ] step 1"));
  });
});

test("retro: triggers properly, routes to fast tier, writes sequential ADRs, and deduplicates lessons", () => {
  const plan = resolveStage(CONFIG, { providers: { claude: { available: true, models: ["claude-haiku-5-5"] } } }, "retro");
  assert.equal(plan.selected.tier, "fast");

  const retroReport = "# Retro: OAuth\n\n## Summary\n- ok\n\n```markdown adr\n# ADR: PKCE\n\nUse PKCE.\n```\n\n```markdown lessons\n- Close HTTP responses.\n- Run checks.sh first.\n```\n";
  validateReport("retro", retroReport, CONFIG);

  withTempDir((tmp) => {
    const repoDir = path.join(tmp, "repo");
    const jobDir = path.join(repoDir, "factory", "jobs", "001-oauth");
    fs.mkdirSync(jobDir, { recursive: true });
    assert.equal(shouldRunRetro({ round: 1 }, jobDir), false);
    assert.equal(shouldRunRetro({ round: 2 }, jobDir), true);

    const job = { id: "001-oauth", title: "Add OAuth login", round: 2 };
    const r1 = applyRetroOutputs(repoDir, CONFIG, job, jobDir, retroReport);
    assert.equal(r1.adr_path, path.join(repoDir, "docs", "adr", "ADR-0001-add-oauth-login.md"));
    assert.equal(r1.added_lessons.length, 2);

    const addedAgain = appendUniqueLessons(path.join(repoDir, "docs", "lessons-learned.md"), "- close http responses.\n- Brand new lesson.\n");
    assert.deepEqual(addedAgain, ["Brand new lesson."]);

    const r2 = applyRetroOutputs(repoDir, CONFIG, job, jobDir, retroReport);
    assert.equal(r2.adr_path, path.join(repoDir, "docs", "adr", "ADR-0002-add-oauth-login.md"));

    const r3 = applyRetroOutputs(repoDir, { ...CONFIG, retro: { write_to_repo: false } }, job, jobDir, retroReport);
    assert.equal(r3.adr_path, path.join(jobDir, "adr.md"));
  });
});

test("orchestrator: provider rate-limit or CLI crash on dirty worktree preserves 100% of modified/untracked files and writes WIP patch", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sf-test-"));
  try {
    const wt = path.join(tmp, "wt");
    const jobDir = path.join(tmp, "jobs", "001-wip");
    fs.mkdirSync(wt, { recursive: true });
    fs.mkdirSync(jobDir, { recursive: true });

    const gitRun = (...args) => {
      const r = spawnSync("git", args, {
        cwd: wt,
        env: { ...process.env, GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "t@example.com" },
        encoding: "utf-8",
      });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout || "";
    };
    gitRun("init", "-b", "main");
    fs.writeFileSync(path.join(wt, "app.js"), "export const v = 1;\n");
    gitRun("add", ".");
    gitRun("commit", "-m", "init");

    // Simulate multi-round dirty worktree: modified tracked file + new untracked file
    fs.writeFileSync(path.join(wt, "app.js"), "export const v = 2;\nexport const feature = true;\n");
    fs.writeFileSync(path.join(wt, "untracked-work.js"), "export const keepMe = 42;\n");
    fs.writeFileSync(path.join(jobDir, "task.md"), "# Task\n");

    const job = { id: "001-wip", title: "Preserve WIP", round: 2, worktree: wt, intake: { complexity: "medium", risk: "medium" } };
    const availability = {
      providers: {
        codex: { available: true, models: ["default"] },
        claude: { available: true, models: ["claude-sonnet-5-5"] },
      },
    };

    const gitCalls = [];
    const spyGit = (cwd, ...args) => {
      gitCalls.push(args);
      assert.notEqual(args[0], "reset", "must NEVER call git reset on worktree");
      assert.notEqual(args[0], "clean", "must NEVER call git clean on worktree");
      return gitRun(...args);
    };

    // 1. Synchronous executeStage with provider rate limit + CLI crash
    assert.throws(
      () =>
        executeStage({
          repo: REPO,
          config: CONFIG,
          availability,
          job,
          jobDir,
          role: "builder",
          outputFile: "build.md",
          execFn: () => [1, "", "error: You've hit your usage limit. try again at 2:15 PM."],
          gitFn: spyGit,
        }),
      FactoryError,
    );

    // 2. Async executeStageAsync with CLI crash
    await assert.rejects(
      () =>
        executeStageAsync({
          repo: REPO,
          config: CONFIG,
          availability,
          job,
          jobDir,
          role: "builder",
          outputFile: "build.md",
          execStreamFn: async () => [1, "", "segfault: CLI crashed unexpectedly"],
          gitFn: spyGit,
        }),
      FactoryError,
    );

    // Verify 100% of modified and untracked files survived untouched
    assert.equal(fs.readFileSync(path.join(wt, "app.js"), "utf-8"), "export const v = 2;\nexport const feature = true;\n");
    assert.equal(fs.readFileSync(path.join(wt, "untracked-work.js"), "utf-8"), "export const keepMe = 42;\n");

    // Verify WIP snapshot patch was written under round-2/
    const round2Files = fs.readdirSync(path.join(jobDir, "round-2")).filter((f) => f.startsWith("wip-") && f.endsWith(".patch"));
    assert.ok(round2Files.length >= 1, "expected at least one wip-*.patch snapshot");
    const patchContent = fs.readFileSync(path.join(jobDir, "round-2", round2Files[0]), "utf-8");
    assert.ok(patchContent.includes("+export const feature = true;"));
    assert.ok(patchContent.includes("untracked-work.js"));
    assert.ok(gitCalls.every((a) => a[0] !== "reset" && a[0] !== "clean"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("schema and skill symlink exist and are valid", () => {
  const schema = JSON.parse(fs.readFileSync(path.join(REPO, "factory", "schema.json"), "utf-8"));
  for (const key of ["job", "grill", "eventLine", "requestLine", "decisionCard"]) {
    assert.ok(key in schema.$defs);
  }
  const claudeSkill = path.join(REPO, ".claude", "skills", "factory", "SKILL.md");
  const agentSkill = path.join(REPO, ".agents", "skills", "factory", "SKILL.md");
  assert.equal(fs.lstatSync(claudeSkill).isSymbolicLink(), true);
  assert.equal(fs.realpathSync(claudeSkill), fs.realpathSync(agentSkill));
});

test("orchestrator: executeStageAsync falls back on empty agy permission error, records adapted model, and deduplicates circuit", async () => {
  await withTempDir(async (tmp) => {
    const jobsDir = path.join(tmp, "jobs");
    const jobDir = path.join(jobsDir, "002-agy-fallback");
    const targetRepo = path.join(tmp, "app");
    fs.mkdirSync(jobDir, { recursive: true });
    fs.mkdirSync(targetRepo, { recursive: true });

    const job = {
      id: "002-agy-fallback",
      issue: null,
      pr: null,
      branch: "factory/002-agy-fallback",
      worktree: null,
      target_repos: [{ name: "app", path: targetRepo, base_branch: "main" }],
      round: 0,
      intake: {},
    };
    const availability = {
      providers: {
        antigravity: { available: true, models: ["gemini-4-neon-medium", "gemini-4-neon-high"] },
        codex: { available: true, models: ["default"] },
      },
    };
    const customConfig = {
      ...CONFIG,
      tiers: {
        ...CONFIG.tiers,
        standard: [
          { provider: "antigravity", model: "gemini-4-neon-medium" },
          { provider: "antigravity", model: "gemini-4-neon-high" },
          { provider: "codex", model: "default" },
        ],
      },
      stage_routing: {
        ...CONFIG.stage_routing,
        intake: { tier: "standard", effort: "low" },
      },
    };

    const invoked = [];
    const [report, selected] = await executeStageAsync({
      repo: REPO,
      config: customConfig,
      availability,
      job,
      jobDir,
      role: "intake",
      outputFile: "intake.md",
      execStreamFn: async (invocation) => {
        invoked.push(`${invocation.target.provider}/${invocation.target.model}`);
        if (invocation.target.provider === "antigravity") {
          return [
            0,
            JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "" } }) + "\n",
            "jetski: no output produced — a tool required the \"command\" permission that headless mode cannot prompt for, so it was auto-denied.",
          ];
        }
        return [
          0,
          JSON.stringify({
            type: "item.completed",
            item: {
              type: "agent_message",
              text: "DECISION: ACCEPT\nCOMPLEXITY: low\nRISK: low\nSURFACES: none\nRESCOPED: no\n\n## Summary\n- Accepted.\n",
            },
          }) + "\n",
          "",
        ];
      },
    });

    assert.ok(report.startsWith("DECISION: ACCEPT"));
    assert.equal(selected.provider, "codex");
    assert.equal(selected.model, "default");
    // gemini-4-neon-high with effort=low adapts to gemini-4-neon-low, which is already circuited after gemini-4-neon-medium adapted to it
    assert.deepEqual(invoked, ["antigravity/gemini-4-neon-low", "codex/default"]);

    const routing = readRoutingEvents(jobDir);
    assert.equal(routing.length, 2);
    assert.equal(routing[0].model, "gemini-4-neon-low");
    assert.equal(routing[0].error_class, "provider_permission_denied");
    assert.equal(routing[0].action, "fallback");
    assert.equal(routing[0].circuit_open, true);
    assert.equal(routing[1].provider, "codex");
    assert.equal(routing[1].action, "fallback");

    const activityLines = fs
      .readFileSync(path.join(jobDir, "activity.jsonl"), "utf-8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const startEvt = activityLines.find((e) => e.type === "start" && e.provider.startsWith("antigravity/"));
    assert.equal(startEvt.model, "gemini-4-neon-low");
    assert.equal(startEvt.provider, "antigravity/gemini-4-neon-low");
  });
});

test("orchestrator: executeStageAsync reads settings.json live, falls back cleanly, and yields to job override", async () => {
  await withTempDir(async (tmp) => {
    const jobsDir = path.join(tmp, "jobs");
    const jobDir = path.join(jobsDir, "003-settings");
    const targetRepo = path.join(tmp, "app");
    fs.mkdirSync(jobDir, { recursive: true });
    fs.mkdirSync(targetRepo, { recursive: true });

    saveSettings(
      jobsDir,
      {
        version: 1,
        stages: {
          intake: { provider: "antigravity", model: "gemini-4-neon-high", effort: "high" },
        },
      },
      CONFIG,
    );

    const availability = {
      providers: {
        antigravity: { available: true, models: ["gemini-4-neon-high"] },
        codex: { available: true, models: ["default"] },
      },
    };
    const job = {
      id: "003-settings",
      issue: null,
      pr: null,
      branch: "factory/003-settings",
      worktree: null,
      target_repos: [{ name: "app", path: targetRepo, base_branch: "main" }],
      round: 0,
      intake: {},
    };

    const calls = [];
    const [report1, sel1] = await executeStageAsync({
      repo: REPO,
      config: CONFIG,
      availability,
      job,
      jobDir,
      role: "intake",
      outputFile: "intake.md",
      execStreamFn: async (invocation) => {
        calls.push(`${invocation.target.provider}/${invocation.target.model}:${invocation.effort_applied}`);
        if (invocation.target.provider === "antigravity") {
          return [1, "", "Error 429: rate limit exceeded"];
        }
        return [
          0,
          JSON.stringify({
            type: "item.completed",
            item: {
              type: "agent_message",
              text: "DECISION: ACCEPT\nCOMPLEXITY: low\nRISK: low\nSURFACES: none\nRESCOPED: no\n\n## Summary\n- Accepted.\n",
            },
          }) + "\n",
          "",
        ];
      },
    });
    assert.ok(report1.startsWith("DECISION: ACCEPT"));
    assert.equal(sel1.provider, "codex");
    assert.deepEqual(calls, ["antigravity/gemini-4-neon-high:high", "codex/default:high"]);

    // Job override takes precedence over settings.json
    const calls2 = [];
    const [, sel2] = await executeStageAsync({
      repo: REPO,
      config: CONFIG,
      availability,
      job: { ...job, provider_override: "codex", model_override: "default", effort_override: "medium" },
      jobDir,
      role: "intake",
      outputFile: "intake.md",
      execStreamFn: async (invocation) => {
        calls2.push(`${invocation.target.provider}/${invocation.target.model}:${invocation.effort_applied}`);
        return [
          0,
          JSON.stringify({
            type: "item.completed",
            item: {
              type: "agent_message",
              text: "DECISION: ACCEPT\nCOMPLEXITY: low\nRISK: low\nSURFACES: none\nRESCOPED: no\n\n## Summary\n- Accepted.\n",
            },
          }) + "\n",
          "",
        ];
      },
    });
    assert.equal(sel2.provider, "codex");
    assert.deepEqual(calls2, ["codex/default:medium"]);
  });
});
