import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  advanceJob,
  ANSWER_MARKER,
  continuePhase,
  createTask,
  finishGrill,
  MARKER,
  openPrsForJob,
  repliedSinceQuestion,
  setJobPhases,
  shouldGrill,
  syncJob,
  TRANSITIONS,
  WAITING,
} from "../factory/bin/job";
import { ensureWatcherRunning, isWatcherLive, parseRunArgv } from "../factory/bin/run";
import { appendActivity, maybeRotateActivity, readActivityChunk } from "../factory/lib/activity.mjs";
import { classifyError, extractRetryHint, parseInvocationResult, summarizeStreamLine } from "../factory/lib/adapters.mjs";
import { ceremonyPromptBlock, deriveCeremonyLevel, getCeremonyPolicy, normalizeCeremonyLevel } from "../factory/lib/ceremony.mjs";
import { DecisionSchemaError, extractPlanPhases, renderGrillDecisionsMd, validateDecisionsPayload } from "../factory/lib/decisions.mjs";
import { drainGlobalRequests, drainJobEvents, hasPendingEvents } from "../factory/lib/events.mjs";
import { buildStagePrompt } from "../factory/lib/orchestrator.mjs";
import { discoverTargetRepos, jobWorktreePath, resolveJobsDir, resolveRepoScript } from "../factory/lib/paths.mjs";
import { resolveStage } from "../factory/lib/router.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DASHBOARD_BIN = path.join(REPO, "factory", "bin", "dashboard");

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-test-"));
  const done = () => fs.rmSync(dir, { recursive: true, force: true });
  try {
    const res = fn(dir);
    if (res && typeof res.then === "function") return res.finally(done);
    done();
    return res;
  } catch (err) {
    done();
    throw err;
  }
}

function startDashboard(jobsDir, extraArgs = [], extraEnv = null) {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [DASHBOARD_BIN, "--jobs-dir", jobsDir, "--port", "0", ...extraArgs], {
      stdio: ["ignore", "pipe", "pipe"],
      env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
    });
    let buf = "";
    let errBuf = "";
    proc.stderr.on("data", (c) => (errBuf += c));
    proc.stdout.on("data", (chunk) => {
      buf += chunk;
      const idx = buf.indexOf("\n");
      if (idx !== -1) {
        try {
          resolve({ proc, ready: JSON.parse(buf.slice(0, idx)) });
        } catch (e) {
          proc.kill();
          reject(e);
        }
      }
    });
    proc.on("exit", (code) => {
      if (!buf.includes("\n")) reject(new Error(`dashboard exited ${code}: ${errBuf}`));
    });
  });
}

test("job: transitions, grill triggers, mirrored answer detection, design.md, design-visual.html, and multi-repo PR cross-links", () => {
  assert.ok(TRANSITIONS.intake.has("grill"));
  assert.ok(TRANSITIONS.intake.has("build"));
  assert.deepEqual([...TRANSITIONS.grill].sort(), ["build", "on-hold", "rejected", "spec"]);
  assert.ok(TRANSITIONS.gate.has("pr-ready"));
  assert.ok(TRANSITIONS["needs-human"].has("merging"));
  assert.ok(WAITING.has("grill"));

  assert.equal(shouldGrill({ intake: { risk: "high", complexity: "low" } }, []), true);
  assert.equal(shouldGrill({ intake: { risk: "low", complexity: "low" } }, ["factory:grill"]), true);
  assert.equal(shouldGrill({ intake: { risk: "medium", complexity: "medium" } }, ["factory"]), false);

  assert.equal(
    repliedSinceQuestion(
      {
        author: { login: "bob" },
        comments: [
          { author: { login: "alice" }, createdAt: "2026-12-11T08:00:00Z", body: `${MARKER}\nQuestion?` },
          { author: { login: "alice" }, createdAt: "2026-12-11T08:05:00Z", body: `${ANSWER_MARKER}\nQ1: A` },
        ],
      },
      "alice",
    ),
    true,
  );

  withTempDir((tmp) => {
    const jobsDir = path.join(tmp, "jobs");
    const repoA = path.join(tmp, "api");
    const repoB = path.join(tmp, "web");
    fs.mkdirSync(path.join(repoA, ".git"), { recursive: true });
    fs.mkdirSync(path.join(repoB, ".git"), { recursive: true });

    const job = createTask("Sync auth across api and web", "Shared JWT validation.", { repoArgs: [repoA, repoB], jobsDir });
    assert.equal(job.issue, null);
    assert.deepEqual(job.target_repos.map((r) => r.name), ["api", "web"]);
    const jdir = path.join(jobsDir, job.id);
    assert.equal(job.worktree, jobWorktreePath(jdir, "api"));

    fs.writeFileSync(path.join(jdir, "investigation.md"), "# Investigation\n- api/auth.mjs\n", "utf-8");
    fs.writeFileSync(path.join(jdir, "visual.html"), "<!doctype html><html><body>Proto</body></html>\n", "utf-8");
    job.stage = "grill";
    job.agents = { reviewers: { code: "fast" } };
    const updated = finishGrill(job, { jobsDir, ensureWorktreeFn: () => {} });
    assert.equal(updated.stage, "spec");
    assert.ok(fs.existsSync(path.join(jdir, "design-visual.html")));
    const designMd = fs.readFileSync(path.join(jdir, "design.md"), "utf-8");
    assert.ok(designMd.includes("## Target Repositories"));
    assert.ok(designMd.includes("api/auth.mjs"));
    assert.ok(designMd.includes("design-visual.html"));

    const ghCalls = [];
    updated.issue = 42;
    updated.ceremony = { level: "small_feature" };
    fs.writeFileSync(path.join(jdir, "build.md"), "## PR summary\nFix login.\n## PR changes\n- **Auth:** Refresh tokens.\n## PR evidence\nTests: PASS 24/24 passing");
    fs.writeFileSync(path.join(jdir, "routing.jsonl"), JSON.stringify({ role: "builder", status: "ok", provider: "OpenAI", model: "codex", effort: "medium" }));
    const prJob = openPrsForJob(updated, {
      jobsDir,
      gitFn: () => ({ status: 0, stdout: "", stderr: "" }),
      ghFn: (cwd, ...args) => {
        ghCalls.push([path.basename(cwd), args]);
        if (args[0] === "pr" && args[1] === "list") return "[]";
        if (args[0] === "pr" && args[1] === "create") {
          const name = path.basename(cwd);
          return `https://github.com/org/${name}/pull/${name === "api" ? 10 : 20}`;
        }
        return "";
      },
    });
    assert.equal(prJob.prs.length, 2);
    const edits = ghCalls.filter(([, a]) => a[0] === "pr" && a[1] === "edit");
    assert.equal(edits.length, 2);
    for (const [, args] of ghCalls.filter(([, a]) => ["create", "edit"].includes(a[1]))) {
      const body = args.at(-1).replace(/^--body=/, "");
      assert.deepEqual(body.match(/^## .+$/gm), ["## TL;DR", "## Changes", "## Evidence", "## AI Context"]);
      for (const value of ["Fix login.", "small_feature", "Closes #42", "Refresh tokens.", "✅ | 24/24 passing", "Software Factory", "OpenAI | codex | `medium`"]) {
        assert.ok(body.includes(value), value);
      }
      assert.doesNotMatch(body, /{{/);
    }
    assert.ok(edits[0][1].at(-1).includes("https://github.com/org/web/pull/20"));
    assert.ok(edits[1][1].at(-1).includes("https://github.com/org/api/pull/10"));
  });
});

test("paths & global mode: resolveJobsDir, discoverTargetRepos, script precedence, and external repo start/route", () => {
  withTempDir((tmp) => {
    const fakeHome = path.join(tmp, "factory-home");
    fs.mkdirSync(fakeHome);
    fs.symlinkSync(path.join(REPO, "factory"), path.join(fakeHome, "factory"));

    const ws = path.join(tmp, "ws");
    const repoA = path.join(ws, "api");
    const repoB = path.join(ws, "web");
    fs.mkdirSync(path.join(repoA, ".git"), { recursive: true });
    fs.mkdirSync(path.join(repoB, ".git"), { recursive: true });
    fs.mkdirSync(path.join(repoA, ".factory"), { recursive: true });
    fs.writeFileSync(path.join(repoA, ".factory", "checks.sh"), "#!/bin/sh\nexit 0\n");

    const origJobsEnv = process.env.FACTORY_JOBS_DIR;
    delete process.env.FACTORY_JOBS_DIR;
    try {
      assert.equal(resolveJobsDir({ cwd: repoA, factoryHome: fakeHome }), path.join(fakeHome, "jobs"));
      assert.deepEqual(discoverTargetRepos({ cwd: ws }).map((r) => r.name), ["api", "web"]);
      assert.equal(resolveRepoScript(repoA, "checks.sh", REPO), path.join(repoA, ".factory", "checks.sh"));
      assert.equal(resolveRepoScript(repoA, "index.sh", REPO), path.join(REPO, "factory", "index.sh"));
    } finally {
      if (origJobsEnv !== undefined) process.env.FACTORY_JOBS_DIR = origJobsEnv;
    }

    // End-to-end global mode from external caller repo without FACTORY_JOBS_DIR
    const callerRepo = path.join(tmp, "lofi-animator");
    fs.mkdirSync(callerRepo);
    spawnSync("git", ["init", "-b", "main"], { cwd: callerRepo });
    const env = { ...process.env, FACTORY_HOME: fakeHome };
    delete env.FACTORY_JOBS_DIR;
    const driver = `
      import { CALLER_CWD, factory, JOBS, loadJob } from ${JSON.stringify("file://" + path.join(fakeHome, "factory", "bin", "run"))};
      import fs from "node:fs";
      import path from "node:path";
      const jid = factory("job", "create-task", "--title", "Add beat sync", { cwd: CALLER_CWD, stdin: "Sync beat" }).stdout.trim();
      fs.writeFileSync(path.join(JOBS, jid, "intake.md"), "DECISION: ACCEPT\\nCOMPLEXITY: low\\nRISK: low\\nSURFACES: none\\nRESCOPED: no\\n\\n## Summary\\n- ok\\n");
      factory("route", jid);
      const finalJob = loadJob(jid);
      console.log(JSON.stringify({ jobsDir: JOBS, jobId: jid, targetRepos: finalJob.target_repos, agents: finalJob.agents }));
    `;
    const res = spawnSync(process.execPath, ["--input-type=module", "-e", driver], { cwd: callerRepo, env, encoding: "utf-8" });
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout.trim());
    assert.equal(fs.realpathSync(out.jobsDir), fs.realpathSync(path.join(fakeHome, "jobs")));
    assert.equal(fs.realpathSync(out.targetRepos[0].path), fs.realpathSync(callerRepo));
    assert.deepEqual(out.agents, { reviewers: { code: "fast" } });
  });
});

test("events: async non-blocking visual draw queues feedback, superseded conflicts, and fast explore/thread", async () => {
  await withTempDir(async (tmp) => {
    const jobsDir = path.join(tmp, "jobs");
    const jobDir = path.join(jobsDir, "001-async");
    fs.mkdirSync(jobDir, { recursive: true });
    fs.writeFileSync(path.join(jobDir, "job.json"), JSON.stringify({ id: "001-async", stage: "grill", events_handled: 0 }));
    fs.writeFileSync(path.join(jobDir, "grill.json"), JSON.stringify({ agent: { status: "waiting", handled: 0 }, terms: [], visual: null, questions: [], superseded: [] }));
    fs.writeFileSync(path.join(jobDir, "events.jsonl"), JSON.stringify({ type: "send", seq: 1, actions: [{ type: "visualize" }] }) + "\n");
    assert.equal(hasPendingEvents(jobsDir), true);

    let releaseFirst;
    const firstGate = new Promise((r) => (releaseFirst = r));
    const drawCalls = [];
    const runRoleFn = async (role, _out, ctx) => {
      drawCalls.push([role, ctx]);
      if (drawCalls.length === 1) await firstGate;
      const v = drawCalls.length;
      return `# Visual v${v}\n\n## Summary\n- v${v}\n\n\`\`\`html visual\n<!doctype html><html><body>v${v}</body></html>\n\`\`\`\n`;
    };

    const job = { id: "001-async", stage: "grill", events_handled: 0 };
    const promises = [];
    await drainJobEvents(job, jobDir, { runRoleFn, jobCmdFn: () => "", asyncVisual: true, visualPromises: promises });
    assert.ok(JSON.parse(fs.readFileSync(path.join(jobDir, "grill.json"), "utf-8")).visual.drawing);

    fs.appendFileSync(path.join(jobDir, "events.jsonl"), JSON.stringify({ type: "send", seq: 2, actions: [{ type: "visual-feedback", text: "Darker header" }] }) + "\n");
    await drainJobEvents(job, jobDir, { runRoleFn, jobCmdFn: () => "", asyncVisual: true, visualPromises: promises });
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(jobDir, "grill.json"), "utf-8")).visual.queued, ["Darker header"]);

    releaseFirst();
    await Promise.all(promises);
    const finalState = JSON.parse(fs.readFileSync(path.join(jobDir, "grill.json"), "utf-8"));
    assert.equal(finalState.visual.drawing, null);
    assert.equal(finalState.visual.version, 2);
    assert.ok(fs.readFileSync(path.join(jobDir, "visual.html"), "utf-8").includes("v2"));
  });
});

test("dashboard HTTP server: jobs, CSP visual, traversal block, drafts, heartbeat, start/sync, LAN token, and install-global", async () => {
  await withTempDir(async (tmp) => {
    const jobsDir = path.join(tmp, "jobs");
    const jobDir = path.join(jobsDir, "001-demo");
    fs.mkdirSync(jobDir, { recursive: true });
    fs.writeFileSync(path.join(jobDir, "job.json"), JSON.stringify({ id: "001-demo", issue: null, title: "Demo", stage: "grill", round: 0, events_handled: 0 }));
    fs.writeFileSync(path.join(jobDir, "visual.html"), "<!doctype html><html><body>Demo</body></html>\n");
    fs.writeFileSync(path.join(jobDir, "intake.md"), "DECISION: ACCEPT\n\n## Summary\n- ok\n");

    const { proc, ready } = await startDashboard(jobsDir, [], {
      FACTORY_ASK_MOCK_REPLY: "Option A touches src/render/candle.ts:42-68 only; Option B adds save migration.",
    });
    try {
      const base = ready.url.replace(/\/$/, "");
      const htmlResp = await fetch(`${base}/`);
      const html = await htmlResp.text();
      assert.equal(htmlResp.status, 200);
      assert.ok(html.includes("Deliberation") && html.includes("Monitoring") && html.includes("+ New analysis"));
      assert.ok(html.includes("g-opt-custom") && html.includes("g-opt-custom.editing") && html.includes("crumb-status") && html.includes("data-clear-free") && html.includes("jobRef("));
      assert.ok(html.includes("g-why-inline") && html.includes("data-copy-watch") && html.includes("badge-visual") && html.includes("badge-docs") && html.includes("footer-right"));
      assert.ok(html.includes("data-quick-ask") && html.includes("data-use-reply-q") && html.includes("g-scope") && html.includes("g-explore-inline") && html.includes("data-next-open") && html.includes("finish-modal") && html.includes("data-act-preview-ab") && html.includes("data-inbox-filter") && html.includes("listener-pill") && html.includes("data-start-listener"));
      assert.ok(html.includes("reject-modal") && html.includes("data-act-reject-confirm") && html.includes("Reason for rejecting (optional)..."));
      assert.ok(html.includes("submitDiscussionAsk") && html.includes("data-retry-ask") && html.includes("Thinking…") && html.includes("!e.shiftKey"));
      assert.ok(html.includes('data-side-tab="terminal"') && html.includes("badge-terminal") && html.includes("btn-term-jump") && html.includes("stripAnsi"));
      assert.ok(html.includes("cer-badge") && html.includes("start-ceremony") && html.includes("data-ceremony-override") && html.includes("Finish Grill → Build (TDD)") && html.includes("phase-stepper") && html.includes("Verify &amp; Continue to Phase") && html.includes("data-act-continue-phase") && html.includes("ceremonyStageTrackHtml"));
      assert.ok(html.includes('data-ws-tab="details"') && html.includes("d-details") && html.includes("renderDetailsPane") && html.includes("data-copy-path") && html.includes("data-drawer-report"));
      assert.ok(!html.includes("prompt("));

      const visResp = await fetch(`${base}/api/jobs/001-demo/visual`);
      assert.equal(visResp.status, 200);
      assert.ok((visResp.headers.get("content-security-policy") || "").includes("default-src 'none'"));

      const travResp = await fetch(`${base}/api/jobs/001-demo/report/..%2F..%2Fetc%2Fpasswd`);
      assert.ok([400, 403, 404].includes(travResp.status));

      // Heartbeat, /api/listener, /api/jobs/:id/ask & drafts
      const l1 = await (await fetch(`${base}/api/listener`)).json();
      assert.equal(l1.active, false);
      assert.ok(l1.command.endsWith(path.join("factory", "bin", "run") + " --watch --detach"));
      const g1 = await (await fetch(`${base}/api/jobs/001-demo/grill`)).json();
      assert.equal(g1.listener_active, false);
      fs.writeFileSync(path.join(jobsDir, ".watch-heartbeat"), "1");
      const l2 = await (await fetch(`${base}/api/listener`)).json();
      assert.equal(l2.active, true);
      const g2 = await (await fetch(`${base}/api/jobs/001-demo/grill`)).json();
      assert.equal(g2.listener_active, true);

      const badAsk = await fetch(`${base}/api/jobs/001-demo/ask`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ card_id: "q1" }) });
      assert.equal(badAsk.status, 400);
      const okAsk = await (await fetch(`${base}/api/jobs/001-demo/ask`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ card_id: "q1", question: "Which files do A vs B touch?" }),
      })).json();
      assert.equal(okAsk.ok, true);
      assert.equal(okAsk.card_id, "q1");
      assert.ok(okAsk.reply.includes("src/render/candle.ts:42-68"));
      assert.equal(okAsk.thread.length, 2);
      const savedGrill = JSON.parse(fs.readFileSync(path.join(jobDir, "grill.json"), "utf-8"));
      assert.equal(savedGrill.questions[0].thread.length, 2);
      const decisionsMd = renderGrillDecisionsMd(savedGrill, null, "Demo");
      assert.ok(decisionsMd.includes("## Discussion notes") && decisionsMd.includes("src/render/candle.ts:42-68"));

      const draftPayload = { answers: { q1: { kind: "option", option: "A" } }, freeText: {}, threads: { q1: "why?" }, visualFeedback: "" };
      await fetch(`${base}/api/jobs/001-demo/drafts`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(draftPayload) });
      assert.deepEqual(await (await fetch(`${base}/api/jobs/001-demo/drafts`)).json(), draftPayload);

      // Start & sync endpoints + drainGlobalRequests (with ceremony)
      const badStart = await fetch(`${base}/api/jobs/start`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title: "Bad", ceremony: "nope" }) });
      assert.equal(badStart.status, 400);
      const startRes = await (await fetch(`${base}/api/jobs/start`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title: "New Grill", ceremony: "small_feature" }) })).json();
      assert.equal(startRes.ok, true);
      assert.equal(startRes.ceremony, "small_feature");
      const syncRes = await (await fetch(`${base}/api/sync`, { method: "POST" })).json();
      assert.equal(syncRes.ok, true);
      const started = [];
      const drained = drainGlobalRequests(jobsDir, { createIssueFn: (t, _b, l, c) => started.push([t, l, c]) });
      assert.equal(drained.sync_requested, true);
      assert.equal(started.length, 1);
      assert.equal(started[0][2], "small_feature");
    } finally {
      proc.kill();
    }

    // LAN token enforcement
    const lan = await startDashboard(jobsDir, ["--lan"]);
    try {
      const base = lan.ready.url.replace(/\/$/, "");
      assert.equal((await fetch(`${base}/api/jobs?t=wrong`)).status, 403);
      assert.equal((await fetch(`${base}/api/jobs?t=${lan.ready.token}`)).status, 200);
    } finally {
      lan.proc.kill();
    }

    // install-global
    const fakeUserHome = path.join(tmp, "user-home");
    fs.mkdirSync(fakeUserHome);
    const ig = spawnSync("bash", [path.join(REPO, "factory", "bin", "install-global"), "--home", fakeUserHome], { cwd: REPO, encoding: "utf-8" });
    assert.equal(ig.status, 0, ig.stderr);
    assert.equal(fs.lstatSync(path.join(fakeUserHome, ".agents", "skills", "factory")).isSymbolicLink(), true);
    assert.equal(fs.lstatSync(path.join(fakeUserHome, ".claude", "skills", "factory")).isSymbolicLink(), true);
  });
});

test("deliberation context upgrades: option scope/impact validation, explore repo-context injection, and Preview A vs B compare_question", async () => {
  // 1. decisions: optional scope & impact
  const validPayload = {
    questions: [
      {
        id: "q1",
        title: "Glow mode",
        level: "check",
        levelReason: "clear winner",
        options: [
          { k: "A", text: "Explicit upgrade", scope: "2 files · no migration" },
          { k: "B", text: "Auto upgrade", impact: "touches renderer + save schema" },
        ],
        rec: { option: "A", why: "Safer for saved projects." },
      },
    ],
  };
  assert.doesNotThrow(() => validateDecisionsPayload(validPayload));
  assert.throws(
    () => validateDecisionsPayload({
      questions: [{ id: "q1", title: "Bad", options: [{ k: "A", text: "x", scope: 123 }], rec: { option: "A", why: "y" } }],
    }),
    DecisionSchemaError,
  );

  await withTempDir(async (tmp) => {
    const jobsDir = path.join(tmp, "jobs");
    const jobDir = path.join(jobsDir, "001-ui");
    fs.mkdirSync(jobDir, { recursive: true });
    fs.writeFileSync(path.join(jobsDir, ".repo-context.md"), "# Repo Context\n");

    // 2. orchestrator: explore & visualizer receive .repo-context.md
    const fakeJob = { id: "001-ui", worktree: tmp, branch: "factory/001-ui", issue: null, pr: null, round: 0 };
    const explorePrompt = buildStagePrompt(tmp, { base_branch: "main" }, fakeJob, jobDir, "explore", "explore.md", "body");
    const visPrompt = buildStagePrompt(tmp, { base_branch: "main" }, fakeJob, jobDir, "visualizer", "visual.md", "body");
    assert.ok(explorePrompt.includes(".repo-context.md"));
    assert.ok(visPrompt.includes(".repo-context.md"));

    // 3. events: Preview A vs B forwards compare_question to visualizer
    fs.writeFileSync(path.join(jobDir, "job.json"), JSON.stringify({ id: "001-ui", stage: "grill", events_handled: 0 }));
    fs.writeFileSync(path.join(jobDir, "grill.json"), JSON.stringify({ agent: { status: "waiting", handled: 0 }, terms: [], visual: null, questions: [], superseded: [] }));
    fs.writeFileSync(path.join(jobDir, "events.jsonl"), JSON.stringify({ type: "send", seq: 1, actions: [{ type: "visualize", q: "q1", text: "Compare A vs B" }] }) + "\n");

    const calls = [];
    await drainJobEvents({ id: "001-ui", stage: "grill", events_handled: 0 }, jobDir, {
      runRoleFn: async (role, _out, ctx) => {
        calls.push([role, ctx]);
        return "# Visual v1\n\n## Summary\n- compared\n\n```html visual\n<!doctype html><html><body>A vs B</body></html>\n```\n";
      },
      jobCmdFn: () => "",
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], "visualizer");
    assert.equal(calls[0][1].compare_question, "q1");
    const state = JSON.parse(fs.readFileSync(path.join(jobDir, "grill.json"), "utf-8"));
    assert.ok(state.visual.note.includes("Q1 A vs B"));
  });
});

test("watcher CLI shorthand & idempotent detached lifecycle", () => {
  // Shorthand flag parsing
  assert.deepEqual(parseRunArgv(["--watch"]), { action: "run", pos: [], flags: { repo: [], watch: true } });
  assert.deepEqual(parseRunArgv(["--watch", "--detach", "--dashboard"]), {
    action: "run",
    pos: [],
    flags: { repo: [], watch: true, detach: true, dashboard: true },
  });
  assert.deepEqual(parseRunArgv(["run", "--watch", "--profile", "fast"]), {
    action: "run",
    pos: [],
    flags: { repo: [], watch: true, profile: "fast" },
  });
  assert.equal(parseRunArgv(["--help"]).action, "help");

  // Idempotent detached startup
  withTempDir((tmp) => {
    const jobsDir = path.join(tmp, "jobs");
    const fakeRun = path.join(tmp, "fake-run.mjs");
    fs.writeFileSync(fakeRun, "setInterval(() => {}, 1000);\n", "utf-8");

    assert.equal(isWatcherLive(jobsDir).live, false);
    const first = ensureWatcherRunning(jobsDir, { runBin: fakeRun });
    try {
      assert.equal(first.started, true);
      assert.equal(first.live, true);
      assert.ok(first.pid > 0);
      assert.ok(fs.existsSync(path.join(jobsDir, ".watch.pid")));
      assert.ok(fs.existsSync(path.join(jobsDir, ".watch-heartbeat")));

      // Second call must be idempotent and not spawn a duplicate
      const second = ensureWatcherRunning(jobsDir, { runBin: fakeRun });
      assert.equal(second.started, false);
      assert.equal(second.live, true);
      assert.equal(second.pid, first.pid);
    } finally {
      if (first.pid) {
        try { process.kill(first.pid, "SIGTERM"); } catch {}
      }
    }
  });
});

test("reject flow: works both with and without a reason (events + job CLI)", async () => {
  await withTempDir(async (tmp) => {
    const jobsDir = path.join(tmp, "jobs");
    const repo = path.join(tmp, "app");
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    const jobBin = path.join(REPO, "factory", "bin", "job");

    for (const [slug, reason] of [["no-reason", ""], ["with-reason", "Out of scope for v1"]]) {
      const job = createTask(`Reject ${slug}`, "Test task", { repoArgs: [repo], jobsDir });
      job.stage = "grill";
      const jdir = path.join(jobsDir, job.id);
      fs.writeFileSync(path.join(jdir, "job.json"), JSON.stringify(job, null, 2));
      fs.writeFileSync(path.join(jdir, "grill.json"), JSON.stringify({ agent: { status: "waiting", handled: 0 }, terms: [], visual: null, questions: [], superseded: [] }));
      fs.writeFileSync(
        path.join(jdir, "events.jsonl"),
        JSON.stringify({ type: "send", seq: 1, actions: [{ type: "reject", reason, text: reason }] }) + "\n",
      );

      const updated = await drainJobEvents(job, jdir, {
        runRoleFn: async () => "",
        jobCmdFn: (subcmd, ...cmdArgs) => {
          const opts = cmdArgs.length && typeof cmdArgs.at(-1) === "object" ? cmdArgs.pop() : {};
          const r = spawnSync(process.execPath, [jobBin, subcmd, ...cmdArgs], {
            cwd: REPO,
            env: { ...process.env, FACTORY_HOME: REPO, FACTORY_JOBS_DIR: jobsDir },
            input: opts.stdin ?? "",
            encoding: "utf-8",
          });
          assert.equal(r.status, 0, r.stderr);
          return r.stdout;
        },
      });
      assert.equal(updated.stage, "rejected");
      const rejMd = fs.readFileSync(path.join(jdir, "rejection.md"), "utf-8");
      assert.ok(rejMd.startsWith("REJECTED"));
      if (reason) assert.ok(rejMd.includes(reason));
    }
  });
});

test("discussion ask error and retry: returns 502 without duplicating user message on retry", async () => {
  await withTempDir(async (tmp) => {
    const jobsDir = path.join(tmp, "jobs");
    const jobDir = path.join(jobsDir, "001-chat");
    fs.mkdirSync(jobDir, { recursive: true });
    fs.writeFileSync(path.join(jobDir, "job.json"), JSON.stringify({ id: "001-chat", issue: null, title: "Chat", stage: "grill", round: 0, events_handled: 0 }));
    fs.writeFileSync(
      path.join(jobDir, "grill.json"),
      JSON.stringify({ agent: { status: "waiting", handled: 0 }, terms: [], visual: null, questions: [{ id: "q1", title: "Glow", status: "open", options: [], thread: [] }], superseded: [] }),
    );

    // 1. Simulated error
    const errSrv = await startDashboard(jobsDir, [], { FACTORY_ASK_MOCK_ERROR: "provider timeout" });
    try {
      const base = errSrv.ready.url.replace(/\/$/, "");
      const res = await fetch(`${base}/api/jobs/001-chat/ask`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ card_id: "q1", question: "What is the rollback risk?" }),
      });
      assert.equal(res.status, 502);
      const body = await res.json();
      assert.equal(body.ok, false);
      assert.ok(body.error.includes("provider timeout"));
    } finally {
      errSrv.proc.kill();
    }

    // 2. Retry succeeds without duplicating the user message
    const okSrv = await startDashboard(jobsDir, [], { FACTORY_ASK_MOCK_REPLY: "Low risk: revert single commit in src/glow.ts:12-30." });
    try {
      const base = okSrv.ready.url.replace(/\/$/, "");
      const res = await fetch(`${base}/api/jobs/001-chat/ask`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ card_id: "q1", question: "What is the rollback risk?" }),
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.ok, true);
      assert.equal(body.thread.length, 2);
      assert.equal(body.thread[0].who, "user");
      assert.equal(body.thread[1].who, "agent");
    } finally {
      okSrv.proc.kill();
    }
  });
});

test("live terminal: activity.jsonl offset/rotation, adapters stream-json/summarize, and GET /api/jobs/:id/terminal", async () => {
  // 1. adapters: stream-json parsing & Codex line summarization
  const claudeStream = [
    JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "src/app.ts" } }] } }),
    JSON.stringify({ type: "result", result: "# Report\n\n## Summary\n- ok\n", usage: { input_tokens: 100, output_tokens: 40 } }),
  ].join("\n");
  const parsedClaude = parseInvocationResult({ kind: "claude-cli" }, 0, claudeStream, "");
  assert.equal(parsedClaude.ok, true);
  assert.equal(parsedClaude.usage.input_tokens, 100);
  assert.equal(
    summarizeStreamLine("codex-cli", "stdout", JSON.stringify({ type: "item.started", item: { type: "command_execution", command: "npm test" } })),
    "$ npm test",
  );
  assert.equal(
    summarizeStreamLine("claude-cli", "stdout", JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "src/app.ts" } }] } })),
    "tool: Read (src/app.ts)",
  );
  assert.equal(
    summarizeStreamLine("codex-cli", "stdout", JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify({ report: "# Decision assistant\n\n## Summary\n- ok" }) } })),
    "report ready: Decision assistant",
  );

  // 2. activity.mjs & HTTP /api/jobs/:id/terminal
  await withTempDir(async (tmp) => {
    const jobsDir = path.join(tmp, "jobs");
    const jobDir = path.join(jobsDir, "001-term");
    fs.mkdirSync(jobDir, { recursive: true });
    fs.writeFileSync(path.join(jobDir, "job.json"), JSON.stringify({ id: "001-term", issue: null, title: "Term", stage: "grill", round: 0, events_handled: 0 }));

    appendActivity(jobDir, {
      run: "r1",
      role: "builder",
      provider: "codex/gpt-5.3-codex",
      provider_name: "codex",
      model: "gpt-5.3-codex",
      effort: "high",
      effort_applied: "high",
      cwd: "/tmp/worktree-demo",
      pid: process.pid,
      type: "start",
      cmd: "codex exec",
    });
    appendActivity(jobDir, { run: "r1", role: "builder", stream: "stdout", type: "line", text: "$ npm test" });

    const c1 = readActivityChunk(jobDir, { tailBytes: 4096 });
    assert.equal(c1.entries.length, 2);
    assert.equal(c1.active_runs.length, 1);
    assert.equal(c1.active_runs[0].role, "builder");
    assert.equal(c1.active_runs[0].provider_name, "codex");
    assert.equal(c1.active_runs[0].model, "gpt-5.3-codex");
    assert.equal(c1.active_runs[0].effort_applied, "high");
    assert.equal(c1.active_runs[0].cwd, "/tmp/worktree-demo");
    assert.equal(c1.active_runs[0].last_line, "$ npm test");

    const srv = await startDashboard(jobsDir);
    try {
      const base = srv.ready.url.replace(/\/$/, "");
      const jobsPayload = await (await fetch(`${base}/api/jobs`)).json();
      assert.equal(jobsPayload[0].live_activity.active, true);
      assert.equal(jobsPayload[0].live_activity.last_line, "$ npm test");
      assert.equal(jobsPayload[0].live_activity.latest_run.cwd, "/tmp/worktree-demo");

      const t1 = await (await fetch(`${base}/api/jobs/001-term/terminal?tail=4096`)).json();
      assert.equal(t1.entries.length, 2);
      assert.equal(t1.active_runs.length, 1);
      assert.equal(t1.latest_run.provider_name, "codex");
      assert.equal(t1.latest_run.model, "gpt-5.3-codex");
      assert.equal(t1.latest_run.effort_applied, "high");
      assert.equal(t1.latest_run.cwd, "/tmp/worktree-demo");

      appendActivity(jobDir, { run: "r1", role: "builder", type: "end", exit_code: 0, duration_ms: 1200 });
      const t2 = await (await fetch(`${base}/api/jobs/001-term/terminal?offset=${t1.offset}`)).json();
      assert.equal(t2.entries.length, 1);
      assert.equal(t2.entries[0].type, "end");
      assert.equal(t2.active_runs.length, 0);
      assert.equal(t2.latest_run.active, false);
      assert.equal(t2.latest_run.exit_code, 0);
      assert.equal(t2.reset, false);

      // Rotation / truncation triggers reset: true when client offset > file size
      const bigPath = path.join(jobDir, "activity.jsonl");
      assert.equal(maybeRotateActivity(bigPath, { maxBytes: 10, keepBytes: 5 }), true);
      const t3 = await (await fetch(`${base}/api/jobs/001-term/terminal?offset=999999`)).json();
      assert.equal(t3.reset, true);
    } finally {
      srv.proc.kill();
    }
  });
});

test("ceremony Paso 1: matrix + guardrail, --ceremony override, small_tweak shortcut, and small_feature TDD mode", () => {
  // 1. Matrix derivation & security/high-risk guardrail
  assert.equal(deriveCeremonyLevel({ complexity: "low", risk: "low", surfaces: [] }), "small_tweak");
  assert.equal(deriveCeremonyLevel({ complexity: "low", risk: "medium", surfaces: ["ui"] }), "small_feature");
  assert.equal(deriveCeremonyLevel({ complexity: "medium", risk: "medium", surfaces: [] }), "small_feature");
  assert.equal(deriveCeremonyLevel({ complexity: "medium", risk: "medium", surfaces: [], rescoped: true }), "big_or_fuzzy");
  assert.equal(deriveCeremonyLevel({ complexity: "high", risk: "low", surfaces: [] }), "big_or_fuzzy");
  assert.equal(deriveCeremonyLevel({ complexity: "low", risk: "high", surfaces: [] }, { proposed: "small_tweak" }), "high_stakes");
  assert.equal(deriveCeremonyLevel({ complexity: "low", risk: "low", surfaces: ["security"] }, { proposed: "small_tweak" }), "high_stakes");
  assert.equal(normalizeCeremonyLevel("tweak"), "small_tweak");
  assert.equal(normalizeCeremonyLevel("feature"), "small_feature");

  // 2. Legacy job without ceremony keeps default behavior
  const legacyPolicy = getCeremonyPolicy({}, { id: "000-old", stage: "grill" });
  assert.equal(legacyPolicy.legacy, true);
  assert.equal(legacyPolicy.skip_spec, false);

  // 3. CLI --ceremony override + small_tweak (intake -> build -> gate -> pr-ready) + idempotent worktree
  withTempDir((tmp) => {
    const jobsDir = path.join(tmp, "jobs");
    const repo = path.join(tmp, "app");
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });

    const tweakJob = createTask("Fix typo in button", "Rename Save to Apply", { repoArgs: [repo], jobsDir, ceremony: "tweak" });
    assert.deepEqual(tweakJob.ceremony, { level: "small_tweak", source: "cli", locked: true });
    const tdir = path.join(jobsDir, tweakJob.id);
    fs.writeFileSync(path.join(tdir, "intake.md"), "DECISION: ACCEPT\nCOMPLEXITY: low\nRISK: low\nSURFACES: none\nRESCOPED: no\n\n## Summary\n- tiny fix\n");
    tweakJob.agents = { reviewers: { code: "fast" } };

    let wtCalls = 0;
    const built = advanceJob(tweakJob, "build", { jobsDir, ensureWorktreeFn: () => { wtCalls += 1; } });
    assert.equal(built.stage, "build");
    assert.equal(built.round, 1);
    assert.equal(wtCalls, 1);
    assert.ok(fs.existsSync(path.join(tdir, "round-1")));

    // gate PASS -> pr-ready directly for small_tweak
    fs.writeFileSync(path.join(tdir, "build.md"), "STATUS: READY\n\n## Summary\n- done\n");
    const gated = advanceJob(built, "gate", { jobsDir });
    fs.writeFileSync(path.join(tdir, "round-1", "checks.md"), "GATE: PASS\n\n## Summary\n- ok\n");
    const prReady = advanceJob(gated, "pr-ready", { jobsDir });
    assert.equal(prReady.stage, "pr-ready");

    // 4. small_feature: finishGrill -> build (skips spec) + strict TDD prompt injection
    const featJob = createTask("Add candle preset", "Save glow presets", { repoArgs: [repo], jobsDir, ceremony: "feature" });
    featJob.stage = "grill";
    featJob.agents = { reviewers: { code: "standard" } };
    let featWtCalls = 0;
    const featBuilt = finishGrill(featJob, { jobsDir, ensureWorktreeFn: () => { featWtCalls += 1; } });
    assert.equal(featBuilt.stage, "build");
    assert.equal(featBuilt.round, 1);
    assert.equal(featWtCalls, 1);

    const builderPrompt = buildStagePrompt(repo, { base_branch: "main" }, featBuilt, path.join(jobsDir, featBuilt.id), "builder", "build.md", "Base body");
    assert.ok(builderPrompt.includes("## Ceremony mode: `small_feature`"));
    assert.ok(builderPrompt.includes("Strict TDD mode"));
    assert.ok(ceremonyPromptBlock("small_tweak", "builder").includes("Direct mode"));
  });
});

test("ceremony Paso 2: extractPlanPhases, phase-check/continue-phase/feedback, ceremony event, and high_stakes frontier/doubt-driven", async () => {
  // 1. extractPlanPhases with multiple phases + safe single-phase fallback
  const multi = extractPlanPhases("# Plan\n\n## Phase 1: [api] Schema & models\n- [ ] a\n\n## Phase 2: [web] Controls\n- [ ] b\n");
  assert.deepEqual(
    multi.map((p) => [p.id, p.title, p.status]),
    [[1, "[api] Schema & models", "pending"], [2, "[web] Controls", "pending"]],
  );
  const fallback = extractPlanPhases("# Plan\n- [ ] single checklist without phase headings\n");
  assert.equal(fallback.length, 1);
  assert.equal(fallback[0].id, 1);

  // 2. gate -> phase-check -> continue-phase -> build (phase 2) + feedback in phase-check repeats phase
  await withTempDir(async (tmp) => {
    const jobsDir = path.join(tmp, "jobs");
    const repo = path.join(tmp, "app");
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    const jobBin = path.join(REPO, "factory", "bin", "job");

    const job = createTask("Multi-phase feature", "Build in phases", { repoArgs: [repo], jobsDir, ceremony: "big_or_fuzzy" });
    const jdir = path.join(jobsDir, job.id);
    setJobPhases(job, "## Phase 1: Data layer\n- [ ] a\n## Phase 2: UI layer\n- [ ] b\n");
    job.stage = "gate";
    job.round = 1;
    job.agents = { reviewers: { code: "standard" } };
    fs.mkdirSync(path.join(jdir, "round-1"), { recursive: true });
    fs.writeFileSync(path.join(jdir, "round-1", "checks.md"), "GATE: PASS\nCOMMIT: abc1234\n\n## Summary\n- ok\n");

    const paused = advanceJob(job, "phase-check", { jobsDir });
    assert.equal(paused.stage, "phase-check");
    assert.equal(paused.phases[0].status, "awaiting-check");
    assert.equal(paused.phases[0].commit, "abc1234");
    assert.ok(WAITING.has("phase-check"));

    // Feedback in phase-check stays on phase 1 and returns to build
    fs.writeFileSync(path.join(jdir, "job.json"), JSON.stringify(paused, null, 2));
    fs.writeFileSync(path.join(jdir, "grill.json"), JSON.stringify({ agent: { status: "waiting", handled: 0 }, terms: [], visual: null, questions: [], superseded: [] }));
    fs.writeFileSync(path.join(jdir, "events.jsonl"), JSON.stringify({ type: "send", seq: 1, actions: [{ type: "feedback", text: "Tighten phase 1 validation" }] }) + "\n");
    const runJobCmd = (subcmd, ...cmdArgs) => {
      const opts = cmdArgs.length && typeof cmdArgs.at(-1) === "object" ? cmdArgs.pop() : {};
      const r = spawnSync(process.execPath, [jobBin, subcmd, ...cmdArgs], {
        cwd: REPO,
        env: { ...process.env, FACTORY_HOME: REPO, FACTORY_JOBS_DIR: jobsDir },
        input: opts.stdin ?? "",
        encoding: "utf-8",
      });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout;
    };
    const afterFb = await drainJobEvents(paused, jdir, { runRoleFn: async () => "", jobCmdFn: runJobCmd });
    assert.equal(afterFb.stage, "build");
    const reloadedFb = JSON.parse(fs.readFileSync(path.join(jdir, "job.json"), "utf-8"));
    assert.equal(reloadedFb.current_phase, 1);

    // continue-phase advances from phase-check -> build phase 2 and injects Active phase into builder prompt
    reloadedFb.stage = "phase-check";
    reloadedFb.events_handled = afterFb.events_handled;
    fs.writeFileSync(path.join(jdir, "job.json"), JSON.stringify(reloadedFb, null, 2));
    fs.appendFileSync(path.join(jdir, "events.jsonl"), JSON.stringify({ type: "send", seq: 2, actions: [{ type: "continue-phase" }] }) + "\n");
    const afterCont = await drainJobEvents(reloadedFb, jdir, { runRoleFn: async () => "", jobCmdFn: runJobCmd });
    assert.equal(afterCont.stage, "build");
    const reloadedP2 = JSON.parse(fs.readFileSync(path.join(jdir, "job.json"), "utf-8"));
    assert.equal(reloadedP2.current_phase, 2);
    assert.equal(reloadedP2.phases[0].status, "verified");
    const p2Prompt = buildStagePrompt(repo, { base_branch: "main" }, reloadedP2, jdir, "builder", "build.md", "Base");
    assert.ok(p2Prompt.includes("Phase 2 — UI layer"));

    // 3. ceremony event allowed in grill (early) and superseded in build (late)
    const earlyJob = createTask("Early ceremony change", "Task", { repoArgs: [repo], jobsDir });
    const ejdir = path.join(jobsDir, earlyJob.id);
    earlyJob.stage = "grill";
    earlyJob.agents = { reviewers: { code: "fast" } };
    fs.writeFileSync(path.join(ejdir, "job.json"), JSON.stringify(earlyJob, null, 2));
    fs.writeFileSync(path.join(ejdir, "grill.json"), JSON.stringify({ agent: { status: "waiting", handled: 0 }, terms: [], visual: null, questions: [], superseded: [] }));
    fs.writeFileSync(path.join(ejdir, "events.jsonl"), JSON.stringify({ type: "send", seq: 1, actions: [{ type: "ceremony", level: "high_stakes" }] }) + "\n");
    await drainJobEvents(earlyJob, ejdir, { runRoleFn: async () => "", jobCmdFn: runJobCmd });
    const upgraded = JSON.parse(fs.readFileSync(path.join(ejdir, "job.json"), "utf-8"));
    assert.deepEqual(upgraded.ceremony, { level: "high_stakes", source: "dashboard", locked: true });
    assert.equal(upgraded.agents.reviewers.security, "frontier");
    assert.equal(upgraded.agents.reviewers.code, "frontier");

    // Superseded when stage is build
    upgraded.stage = "build";
    fs.appendFileSync(path.join(ejdir, "events.jsonl"), JSON.stringify({ type: "send", seq: 2, actions: [{ type: "ceremony", level: "small_tweak" }] }) + "\n");
    await drainJobEvents(upgraded, ejdir, { runRoleFn: async () => "", jobCmdFn: runJobCmd });
    const grillAfterLate = JSON.parse(fs.readFileSync(path.join(ejdir, "grill.json"), "utf-8"));
    assert.ok(grillAfterLate.superseded.length >= 1);

    // 4. high_stakes frontier enforcement in router + Doubt-Driven prompt in approver
    const cfg = JSON.parse(fs.readFileSync(path.join(REPO, "factory", "config.json"), "utf-8"));
    const avail = { providers: { claude: { available: true, models: ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"] } } };
    const plan = resolveStage(cfg, avail, "approver", { risk: "low", profile: "fast", minTier: "frontier" });
    assert.equal(plan.tier, "frontier");
    assert.equal(plan.candidates[0].model, "claude-opus-5-5");

    const approverPrompt = buildStagePrompt(repo, cfg, upgraded, ejdir, "approver", "decision.md", "Base");
    assert.ok(approverPrompt.includes("Doubt-driven & Rollback check"));
    assert.ok(ceremonyPromptBlock("high_stakes", "reviewer-security").includes("Doubt-Driven & Security Hardening"));
  });
});

test("dashboard Details tab: GET /api/jobs/:id/details returns repo, git diff numstat, gate tests, and build/decision summaries", async () => {
  await withTempDir(async (tmp) => {
    const repo = path.join(tmp, "candle-app");
    fs.mkdirSync(repo, { recursive: true });
    const git = (...args) => {
      const r = spawnSync("git", args, {
        cwd: repo,
        env: { ...process.env, GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "t@example.com" },
        encoding: "utf-8",
      });
      assert.equal(r.status, 0, r.stderr);
    };
    git("init", "-b", "main");
    fs.writeFileSync(path.join(repo, "app.js"), "export const a = 1;\n");
    git("add", ".");
    git("commit", "-m", "init");

    git("checkout", "-b", "factory/001-glow");
    fs.writeFileSync(path.join(repo, "app.js"), "export const a = 2;\nexport const b = 3;\n");
    fs.writeFileSync(path.join(repo, "glow.js"), "export const radius = 12;\n");
    git("add", ".");
    git("commit", "-m", "feat: improve glow");

    const jobsDir = path.join(tmp, "jobs");
    const jobDir = path.join(jobsDir, "001-glow");
    fs.mkdirSync(path.join(jobDir, "round-1"), { recursive: true });
    fs.writeFileSync(
      path.join(jobDir, "job.json"),
      JSON.stringify({
        id: "001-glow",
        issue: null,
        title: "Improve candle glow",
        stage: "pr-ready",
        round: 1,
        branch: "factory/001-glow",
        worktree: path.join(jobDir, "worktrees", "candle-app"), // intentionally absent to verify fallback to repo branch
        ceremony: { level: "small_feature", source: "auto", locked: false },
        gate: "PASS",
        reviews: { code: "PASS", ui: "PASS" },
        target_repos: [{ name: "candle-app", path: repo, base_branch: "main", pr: 42, pr_url: "https://github.com/org/candle-app/pull/42" }],
      }),
    );
    fs.writeFileSync(path.join(jobDir, "build.md"), "STATUS: READY\n\n# Build\n\n## Summary\n- Increased glow radius\n- Added glow.js helper\n");
    fs.writeFileSync(path.join(jobDir, "decision.md"), "APPROVE\n\n## Summary\n- All criteria verified\n");
    fs.writeFileSync(
      path.join(jobDir, "round-1", "checks.md"),
      "GATE: PASS\n\n## Summary\n- checks.sh passed in 2s\n\n## checks.sh\nExit 0 in 2s:\n\n```\n✔ glow renders\nℹ tests 2\nℹ pass 2\nℹ fail 0\n```\n",
    );

    const srv = await startDashboard(jobsDir);
    try {
      const base = srv.ready.url.replace(/\/$/, "");
      const res = await fetch(`${base}/api/jobs/001-glow/details`);
      assert.equal(res.status, 200);
      const det = await res.json();
      assert.equal(det.repos.length, 1);
      assert.equal(det.repos[0].name, "candle-app");
      assert.equal(det.repos[0].pr, 42);
      assert.ok(det.repos[0].commit && det.repos[0].commit.length >= 7);
      assert.equal(det.changed_files.total, 2);
      const byPath = Object.fromEntries(det.changed_files.files.map((f) => [f.path, f]));
      assert.equal(byPath["app.js"].status, "M");
      assert.equal(byPath["app.js"].added, 2);
      assert.equal(byPath["app.js"].deleted, 1);
      assert.equal(byPath["glow.js"].status, "A");
      assert.equal(det.gate.verdict, "PASS");
      assert.equal(det.gate.report_path, "round-1/checks.md");
      assert.ok(det.gate.test_lines.some((l) => l.includes("pass 2")));
      assert.deepEqual(det.what_was_done.build_summary, ["Increased glow radius", "Added glow.js helper"]);
      assert.deepEqual(det.what_was_done.decision_summary, ["All criteria verified"]);
      assert.equal(det.ceremony.level, "small_feature");
      assert.equal(det.reviews.code, "PASS");

      // Inline diff endpoint returns git diff for a changed file and rejects traversal
      const diffRes = await fetch(`${base}/api/jobs/001-glow/diff?file=app.js&repo=candle-app`);
      assert.equal(diffRes.status, 200);
      const diffPayload = await diffRes.json();
      assert.ok(diffPayload.diff.includes("+export const b = 3;"));
      const badDiff = await fetch(`${base}/api/jobs/001-glow/diff?file=../secret.txt`);
      assert.equal(badDiff.status, 400);

      // needs_human_reason extraction + resume-gate event transition
      const nhJob = JSON.parse(fs.readFileSync(path.join(jobDir, "job.json"), "utf-8"));
      nhJob.stage = "needs-human";
      nhJob.events_handled = 0;
      fs.writeFileSync(path.join(jobDir, "job.json"), JSON.stringify(nhJob));
      fs.writeFileSync(path.join(jobDir, "build.md"), "STATUS: BLOCKED\n\n## Blocked\nchecks.sh failed in external repo.\n");
      const jobsList = await (await fetch(`${base}/api/jobs`)).json();
      assert.equal(jobsList[0].needs_human_reason.kind, "blocked");
      assert.ok(jobsList[0].needs_human_reason.summary.includes("checks.sh failed"));

      // Reviewer CHANGES reason when build.md is READY
      fs.writeFileSync(path.join(jobDir, "build.md"), "STATUS: READY\n\n# Build\n\n## Summary\n- Done\n");
      fs.writeFileSync(path.join(jobDir, "round-1", "review-ui.md"), "VERDICT: CHANGES\n\n## Summary\n- Mobile spacing needs adjustment\n");
      const jobsListRev = await (await fetch(`${base}/api/jobs`)).json();
      assert.equal(jobsListRev[0].needs_human_reason.kind, "review_changes");
      assert.ok(jobsListRev[0].needs_human_reason.summary.includes("Mobile spacing needs adjustment"));

      // Read-only branch chat GET/POST
      const chatEmpty = await (await fetch(`${base}/api/jobs/001-glow/chat`)).json();
      assert.deepEqual(chatEmpty.messages, []);

      const srvChat = await startDashboard(jobsDir, [], { FACTORY_ASK_MOCK_REPLY: "Checked glow.js:1 — radius is 12." });
      try {
        const cBase = srvChat.ready.url.replace(/\/$/, "");
        const postRes = await fetch(`${cBase}/api/jobs/001-glow/chat`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ question: "What radius is used?" }),
        });
        assert.equal(postRes.status, 200);
        const postData = await postRes.json();
        assert.equal(postData.ok, true);
        assert.equal(postData.reply, "Checked glow.js:1 — radius is 12.");
        assert.equal(postData.messages.length, 2);
      } finally {
        srvChat.proc.kill();
      }

      const calls = [];
      fs.writeFileSync(path.join(jobDir, "events.jsonl"), JSON.stringify({ type: "send", seq: 1, actions: [{ type: "resume-gate" }] }) + "\n");
      const afterResume = await drainJobEvents(nhJob, jobDir, {
        runRoleFn: async () => "",
        jobCmdFn: (...a) => { calls.push(a); return ""; },
      });
      assert.equal(afterResume.stage, "gate");
      assert.deepEqual(calls[0], ["advance", "001-glow", "gate"]);

      // Usage limit detection, retry hint, preferredProvider routing, /api/providers, and hold/resume events
      const [errCls, isProvErr] = classifyError(1, "", "error: You've hit your usage limit. Upgrade to Pro or try again at 2:15 PM.");
      assert.equal(errCls, "provider_quota");
      assert.equal(isProvErr, true);
      assert.equal(extractRetryHint("You've hit your usage limit. try again at 2:15 PM."), "try again at 2:15 PM");

      const cfg = JSON.parse(fs.readFileSync(path.join(REPO, "factory", "config.json"), "utf-8"));
      const avail = {
        providers: {
          codex: { available: true, models: ["default"] },
          claude: { available: true, models: ["claude-sonnet-5-5"] },
        },
      };
      const plan = resolveStage(cfg, avail, "builder", { preferredProvider: "claude", preferredModel: "claude-sonnet-5-5", preferredEffort: "high" });
      assert.equal(plan.candidates[0].provider, "claude");
      assert.equal(plan.candidates[0].model, "claude-sonnet-5-5");
      assert.equal(plan.candidates[0].effort, "high");

      const provRes = await (await fetch(`${base}/api/providers`)).json();
      assert.ok(Array.isArray(provRes.providers) && provRes.providers.length > 0);
      assert.ok(Array.isArray(provRes.providers[0].models) && provRes.providers[0].models.length > 0);
      assert.deepEqual(provRes.effort_levels, ["low", "medium", "high"]);

      const holdCalls = [];
      nhJob.stage = "build";
      nhJob.events_handled = 1;
      fs.appendFileSync(path.join(jobDir, "events.jsonl"), JSON.stringify({ type: "send", seq: 2, actions: [{ type: "hold", reason: "manual", text: "Waiting for quota" }] }) + "\n");
      const afterHold = await drainJobEvents(nhJob, jobDir, {
        runRoleFn: async () => "",
        jobCmdFn: (...a) => { holdCalls.push(a); return ""; },
      });
      assert.equal(afterHold.stage, "on-hold");
      assert.equal(holdCalls[0][0], "hold");

      afterHold.hold = { reason: "provider_quota", resume_stage: "build" };
      fs.appendFileSync(path.join(jobDir, "events.jsonl"), JSON.stringify({ type: "send", seq: 3, actions: [{ type: "resume", provider: "claude" }] }) + "\n");
      const afterUnhold = await drainJobEvents(afterHold, jobDir, {
        runRoleFn: async () => "",
        jobCmdFn: (...a) => { holdCalls.push(a); return ""; },
      });
      assert.equal(afterUnhold.stage, "build");
      assert.equal(afterUnhold.provider_override, "claude");

      // Immediate stop endpoint kills active process tree (parent + child), pauses job, and writes .stop-requested
      fs.writeFileSync(path.join(jobDir, "job.json"), JSON.stringify({ ...nhJob, stage: "build" }));
      const childPidFile = path.join(jobDir, "grandchild.pid");
      const dummyProc = spawn(
        process.execPath,
        [
          "-e",
          `const { spawn } = require("node:child_process"); const fs = require("node:fs");
           const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 10000)"]);
           fs.writeFileSync(${JSON.stringify(childPidFile)}, String(gc.pid));
           setInterval(() => {}, 10000);`,
        ],
        { detached: process.platform !== "win32", stdio: "ignore" },
      );
      for (let i = 0; i < 40 && !fs.existsSync(childPidFile); i++) {
        await new Promise((r) => setTimeout(r, 50));
      }
      const gcPid = Number(fs.readFileSync(childPidFile, "utf-8").trim());
      appendActivity(jobDir, {
        run: "stop-tree-1",
        role: "builder",
        provider: "codex/default",
        pid: dummyProc.pid,
        pgid: process.platform !== "win32" ? dummyProc.pid : null,
        type: "start",
      });
      const stopRes = await fetch(`${base}/api/jobs/001-glow/stop`, { method: "POST" });
      assert.equal(stopRes.status, 200);
      const stopData = await stopRes.json();
      assert.equal(stopData.stage, "on-hold");
      assert.equal(stopData.resume_stage, "build");
      assert.equal(fs.existsSync(path.join(jobDir, ".stop-requested")), true);
      const isAlive = (p) => {
        try {
          process.kill(p, 0);
          try {
            const stat = fs.readFileSync(`/proc/${p}/stat`, "utf-8");
            if (/\)\s+Z\s/.test(stat)) return false;
          } catch {}
          return true;
        } catch {
          return false;
        }
      };
      for (let i = 0; i < 20 && (isAlive(dummyProc.pid) || isAlive(gcPid)); i++) {
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(isAlive(dummyProc.pid), false, "parent builder process should be terminated");
      assert.equal(isAlive(gcPid), false, "descendant child process should be terminated");
    } finally {
      srv.proc.kill();
    }
  });
});

test("reject-to-archive and permanent delete API/CLI/UI", async () => {
  await withTempDir(async (tmp) => {
    const jobsDir = path.join(tmp, "jobs");
    const repo = path.join(tmp, "app");
    fs.mkdirSync(repo, { recursive: true });
    const gitExec = (...args) => {
      const r = spawnSync("git", args, {
        cwd: repo,
        env: { ...process.env, GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "t@example.com" },
        encoding: "utf-8",
      });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout || "";
    };
    gitExec("init", "-b", "main");
    fs.writeFileSync(path.join(repo, "README.md"), "# App\n");
    gitExec("add", ".");
    gitExec("commit", "-m", "init");

    // Job 1: on-hold job with worktree + factory/ branch -> reject -> archive -> permanent delete
    const job1 = createTask("Reject And Delete", "Test reject/archive/delete", { repoArgs: [repo], jobsDir });
    const job1Dir = path.join(jobsDir, job1.id);
    const wt1 = path.join(job1Dir, "worktrees", "app");
    fs.mkdirSync(path.dirname(wt1), { recursive: true });
    gitExec("worktree", "add", "-b", job1.branch, wt1, "main");
    job1.stage = "on-hold";
    job1.worktree = wt1;
    job1.hold = { reason: "provider_quota", provider: "antigravity", resume_stage: "build", message: "quota hit" };
    fs.writeFileSync(path.join(job1Dir, "job.json"), JSON.stringify(job1, null, 2));

    // Job 2: merged job -> reject should return 409
    const job2 = createTask("Already Merged", "Merged job", { repoArgs: [repo], jobsDir });
    const job2Dir = path.join(jobsDir, job2.id);
    job2.stage = "merged";
    fs.writeFileSync(path.join(job2Dir, "job.json"), JSON.stringify(job2, null, 2));

    // Job 3: for CLI `job delete`
    const job3 = createTask("Cli Delete", "Delete via CLI", { repoArgs: [repo], jobsDir });
    const job3Dir = path.join(jobsDir, job3.id);

    const srv = await startDashboard(jobsDir);
    try {
      const base = srv.ready.url.replace(/\/$/, "");

      // 1. POST /api/jobs/:id/reject on on-hold job
      const rejRes = await fetch(`${base}/api/jobs/${job1.id}/reject`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: "No longer needed" }),
      });
      assert.equal(rejRes.status, 200);
      const rejData = await rejRes.json();
      assert.equal(rejData.ok, true);
      assert.equal(rejData.stage, "rejected");
      assert.equal(rejData.archived, true);

      const saved1 = JSON.parse(fs.readFileSync(path.join(job1Dir, "job.json"), "utf-8"));
      assert.equal(saved1.stage, "rejected");
      assert.equal(saved1.archived, true);
      assert.equal(saved1.hold, null);
      assert.equal(saved1.rejection_reason, "No longer needed");
      assert.ok(fs.readFileSync(path.join(job1Dir, "rejection.md"), "utf-8").includes("No longer needed"));

      const listAfterRej = await (await fetch(`${base}/api/jobs`)).json();
      const item1 = listAfterRej.find((j) => j.id === job1.id);
      assert.equal(item1.archived, true);
      assert.equal(item1.rejection_reason, "No longer needed");
      assert.equal(item1.worktree_exists, true);

      const details1 = await (await fetch(`${base}/api/jobs/${job1.id}/details`)).json();
      assert.equal(details1.archived, true);
      assert.equal(details1.rejection_reason, "No longer needed");

      // 2. Rejecting a merged job returns 409
      const mergedRej = await fetch(`${base}/api/jobs/${job2.id}/reject`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: "Nope" }),
      });
      assert.equal(mergedRej.status, 409);

      // 3. DELETE /api/jobs/:id?delete_branch=1 cleans worktree, branch, and directory
      const delRes = await fetch(`${base}/api/jobs/${job1.id}?delete_branch=1`, { method: "DELETE" });
      assert.equal(delRes.status, 200);
      const delData = await delRes.json();
      assert.equal(delData.ok, true);
      assert.equal(delData.deleted, true);
      assert.equal(fs.existsSync(job1Dir), false);
      assert.equal(gitExec("branch", "--list", job1.branch).trim(), "");
      assert.ok(!gitExec("worktree", "list").includes(job1.id));

      const listAfterDel = await (await fetch(`${base}/api/jobs`)).json();
      assert.equal(listAfterDel.some((j) => j.id === job1.id), false);
      const getDeleted = await fetch(`${base}/api/jobs/${job1.id}`);
      assert.equal(getDeleted.status, 404);
    } finally {
      srv.proc.kill();
    }

    // 4. CLI `job delete` removes job directory from disk
    const jobBin = path.join(REPO, "factory", "bin", "job");
    const cliDel = spawnSync(process.execPath, [jobBin, "delete", job3.id], {
      cwd: REPO,
      env: { ...process.env, FACTORY_HOME: REPO, FACTORY_JOBS_DIR: jobsDir },
      encoding: "utf-8",
    });
    assert.equal(cliDel.status, 0, cliDel.stderr);
    assert.equal(fs.existsSync(job3Dir), false);

    // 5. Verify dashboard.html wires data-reject-job, Archive view, and delete modal
    const html = fs.readFileSync(path.join(REPO, "factory", "dashboard.html"), "utf-8");
    assert.ok(html.includes("data-reject-job"));
    assert.ok(html.includes('e.target.closest(\'[data-reject-job]\')'));
    assert.ok(html.includes('data-main-tab="archive"'));
    assert.ok(html.includes('id="view-archive"'));
    assert.ok(html.includes('id="delete-modal"'));
  });
});

test("dashboard settings API and UI: GET/PUT /api/settings, persistence, validation, and HTML wiring", async () => {
  await withTempDir(async (tmp) => {
    const jobsDir = path.join(tmp, "jobs");
    fs.mkdirSync(jobsDir, { recursive: true });
    const srv = await startDashboard(jobsDir);
    try {
      const base = srv.ready.url.replace(/\/$/, "");

      const initialRes = await fetch(`${base}/api/settings`);
      assert.equal(initialRes.status, 200);
      const initial = await initialRes.json();
      assert.equal(initial.version, 1);
      assert.ok(initial.path.endsWith("settings.json"));
      assert.deepEqual(initial.settings, { version: 1, stages: {} });
      assert.ok(initial.stages.some((s) => s.role === "intake"));
      assert.ok(initial.stages.some((s) => s.role === "builder"));
      assert.ok(initial.stages.some((s) => s.role === "reviewer-code"));

      const putRes = await fetch(`${base}/api/settings`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          version: 1,
          stages: {
            intake: { provider: "antigravity", model: "gemini-4-neon-low", effort: "low" },
            builder: { provider: "codex", model: "default", effort: "high" },
            retro: { provider: "auto", model: "auto", effort: "auto" },
          },
        }),
      });
      assert.equal(putRes.status, 200);
      const putData = await putRes.json();
      assert.equal(putData.ok, true);
      assert.deepEqual(putData.settings.stages, {
        intake: { provider: "antigravity", model: "gemini-4-neon-low", effort: "low" },
        builder: { provider: "codex", model: "default", effort: "high" },
      });

      const persisted = JSON.parse(fs.readFileSync(path.join(jobsDir, "settings.json"), "utf-8"));
      assert.deepEqual(persisted, putData.settings);

      const reloadRes = await fetch(`${base}/api/settings`);
      const reloaded = await reloadRes.json();
      assert.deepEqual(reloaded.stages.find((s) => s.role === "intake").override, {
        provider: "antigravity",
        model: "gemini-4-neon-low",
        effort: "low",
      });

      const badRes = await fetch(`${base}/api/settings`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          stages: { intake: { provider: "nonexistent-provider", effort: "low" } },
        }),
      });
      assert.equal(badRes.status, 400);
      const badData = await badRes.json();
      assert.equal(badData.ok, false);
      assert.ok(badData.error.includes("unknown provider"));
    } finally {
      srv.proc.kill();
    }

    const html = fs.readFileSync(path.join(REPO, "factory", "dashboard.html"), "utf-8");
    assert.ok(html.includes('data-main-tab="settings"'));
    assert.ok(html.includes('id="view-settings"'));
    assert.ok(html.includes("/api/settings"));
  });
});

test("dashboard async git details cache invalidates on new commit and UI feedback primitives exist", async () => {
  await withTempDir(async (tmp) => {
    const jobsDir = path.join(tmp, "jobs");
    const repo = path.join(tmp, "app");
    fs.mkdirSync(repo, { recursive: true });
    const gitExec = (...args) => {
      const r = spawnSync("git", args, {
        cwd: repo,
        env: { ...process.env, GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "t@example.com" },
        encoding: "utf-8",
      });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout || "";
    };
    gitExec("init", "-b", "main");
    fs.writeFileSync(path.join(repo, "a.txt"), "one\n");
    gitExec("add", ".");
    gitExec("commit", "-m", "init");

    const job = createTask("Fast Details", "Check async details cache", { repoArgs: [repo], jobsDir });
    const jdir = path.join(jobsDir, job.id);
    const wt = path.join(jdir, "worktrees", "app");
    fs.mkdirSync(path.dirname(wt), { recursive: true });
    gitExec("worktree", "add", "-b", job.branch, wt, "main");
    job.stage = "needs-human";
    job.worktree = wt;
    fs.writeFileSync(path.join(jdir, "job.json"), JSON.stringify(job, null, 2));

    const wtGit = (...args) => {
      const r = spawnSync("git", args, {
        cwd: wt,
        env: { ...process.env, GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "t@example.com" },
        encoding: "utf-8",
      });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout || "";
    };
    fs.writeFileSync(path.join(wt, "a.txt"), "one\ntwo\n");
    wtGit("add", ".");
    wtGit("commit", "-m", "first change");

    const srv = await startDashboard(jobsDir);
    try {
      const base = srv.ready.url.replace(/\/$/, "");
      const d1 = await (await fetch(`${base}/api/jobs/${job.id}/details`)).json();
      assert.equal(d1.changed_files.total, 1);
      assert.equal(d1.changed_files.files[0].path, "a.txt");

      // Second commit inside worktree must invalidate repoDiffCache immediately even within 3s TTL
      fs.writeFileSync(path.join(wt, "b.txt"), "new file\n");
      wtGit("add", ".");
      wtGit("commit", "-m", "second change");

      const d2 = await (await fetch(`${base}/api/jobs/${job.id}/details`)).json();
      assert.equal(d2.changed_files.total, 2);
      assert.ok(d2.changed_files.files.some((f) => f.path === "b.txt"));
    } finally {
      srv.proc.kill();
    }

    const html = fs.readFileSync(path.join(REPO, "factory", "dashboard.html"), "utf-8");
    for (const marker of ['id="toast-stack"', 'id="top-progress"', "function showToast(", "function withButtonBusy(", "class=\"skel"]) {
      assert.ok(html.includes(marker), `expected dashboard.html to include ${marker}`);
    }
  });
});

test("dashboard shutdown requires explicit POST and exits cleanly", { timeout: 8000 }, async () => {
  await withTempDir(async (tmp) => {
    const { proc, ready } = await startDashboard(tmp);
    try {
      const url = ready.url + "api/shutdown";
      const html = await (await fetch(ready.url)).text();
      assert.match(html, /id="stop-server"/);
      assert.notEqual((await fetch(url)).status, 200);
      assert.equal((await fetch(url, { method: "POST" })).status, 403);
      const headers = { "X-Factory-Action": "shutdown", Origin: "https://example.org" };
      assert.equal((await fetch(url, { method: "POST", headers })).status, 403);
      headers.Origin = new URL(url).origin;
      const exit = new Promise(resolve => proc.once("exit", resolve));
      assert.deepEqual(await (await fetch(url, { method: "POST", headers })).json(), { ok: true });
      assert.equal(await exit, 0);
    } finally {
      if (proc.exitCode === null) proc.kill();
    }
  });
});

test("global analysis queues workspace, Jira, files and text for a decision pause", async () => {
  await withTempDir(async tmp => {
    const repo = path.join(tmp, "my project");
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    fs.writeFileSync(path.join(repo, "brief.md"), "Workspace brief");
    fs.symlinkSync(path.join(tmp, "private"), path.join(repo, "escape"));
    fs.writeFileSync(path.join(tmp, "private"), "outside");
    const jobsDir = path.join(tmp, "jobs");
    const { proc, ready } = await startDashboard(jobsDir, [], { PATH: tmp });
    try {
      const send = source => fetch(ready.url + "api/jobs/start", {
        method: "POST", headers: { "X-Factory-Action": "analysis", "Content-Type": "application/json" },
        body: JSON.stringify({ analysis: true, workspace: repo, source, body: "Which design?",
          jira: "TEAM-42", files: [{ name: "notes.txt", text: "Uploaded notes" }], ceremony: "small_tweak" }),
      });
      assert.equal((await send("escape")).status, 400);
      assert.equal((await send("brief.md")).status, 200);
      const result = drainGlobalRequests(jobsDir, {
        createIssueFn(title, body, labels, ceremony, repos) {
          assert.deepEqual(repos, [repo]);
          assert.equal(title, "Which design?");
          for (const part of ["Workspace brief", "TEAM-42", "Uploaded notes"]) assert.ok(body.includes(part));
          const job = createTask(title, body, { repoArgs: repos, ceremony, jobsDir, analysis: true });
          assert.equal(job.analysis_requested, true);
          assert.equal(job.target_repos[0].path, repo);
        },
      });
      assert.equal(result.started.length, 1);
    } finally { proc.kill(); }
  });
});
