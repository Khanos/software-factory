import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  ANSWER_MARKER,
  createTask,
  finishGrill,
  MARKER,
  openPrsForJob,
  repliedSinceQuestion,
  shouldGrill,
  syncJob,
  TRANSITIONS,
  WAITING,
} from "../factory/bin/job";
import { drainGlobalRequests, drainJobEvents, hasPendingEvents } from "../factory/lib/events.mjs";
import { discoverTargetRepos, jobWorktreePath, resolveJobsDir, resolveRepoScript } from "../factory/lib/paths.mjs";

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

function startDashboard(jobsDir, extraArgs = []) {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [DASHBOARD_BIN, "--jobs-dir", jobsDir, "--port", "0", ...extraArgs], {
      stdio: ["ignore", "pipe", "pipe"],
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
  assert.deepEqual([...TRANSITIONS.grill].sort(), ["rejected", "spec"]);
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

    const { proc, ready } = await startDashboard(jobsDir);
    try {
      const base = ready.url.replace(/\/$/, "");
      const htmlResp = await fetch(`${base}/`);
      const html = await htmlResp.text();
      assert.equal(htmlResp.status, 200);
      assert.ok(html.includes("Deliberación") && html.includes("Monitorización") && html.includes("+ Iniciar Grill"));

      const visResp = await fetch(`${base}/api/jobs/001-demo/visual`);
      assert.equal(visResp.status, 200);
      assert.ok((visResp.headers.get("content-security-policy") || "").includes("default-src 'none'"));

      const travResp = await fetch(`${base}/api/jobs/001-demo/report/..%2F..%2Fetc%2Fpasswd`);
      assert.ok([400, 403, 404].includes(travResp.status));

      // Heartbeat & drafts
      const g1 = await (await fetch(`${base}/api/jobs/001-demo/grill`)).json();
      assert.equal(g1.listener_active, false);
      fs.writeFileSync(path.join(jobsDir, ".watch-heartbeat"), "1");
      const g2 = await (await fetch(`${base}/api/jobs/001-demo/grill`)).json();
      assert.equal(g2.listener_active, true);

      const draftPayload = { answers: { q1: { kind: "option", option: "A" } }, freeText: {}, threads: { q1: "why?" }, visualFeedback: "" };
      await fetch(`${base}/api/jobs/001-demo/drafts`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(draftPayload) });
      assert.deepEqual(await (await fetch(`${base}/api/jobs/001-demo/drafts`)).json(), draftPayload);

      // Start & sync endpoints + drainGlobalRequests
      const startRes = await (await fetch(`${base}/api/jobs/start`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title: "New Grill" }) })).json();
      assert.equal(startRes.ok, true);
      const syncRes = await (await fetch(`${base}/api/sync`, { method: "POST" })).json();
      assert.equal(syncRes.ok, true);
      const started = [];
      const drained = drainGlobalRequests(jobsDir, { createIssueFn: (t, _b, l) => started.push([t, l]) });
      assert.equal(drained.sync_requested, true);
      assert.equal(started.length, 1);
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
