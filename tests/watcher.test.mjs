import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { computeFactoryFingerprint, ensureWatcherRunning, isWatcherLive, startWatchHeartbeat } from "../factory/bin/run";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RUN_BIN = path.join(REPO, "factory", "bin", "run");

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-watcher-test-"));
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

test("isWatcherLive returns live:true for a live PID even with a 60s stale heartbeat", () => {
  withTempDir((tmp) => {
    const pidPath = path.join(tmp, ".watch.pid");
    const hbPath = path.join(tmp, ".watch-heartbeat");
    fs.writeFileSync(pidPath, `${process.pid}\n`, "utf-8");
    fs.writeFileSync(hbPath, String(Date.now() - 60_000), "utf-8");
    const oldTime = new Date(Date.now() - 60_000);
    fs.utimesSync(hbPath, oldTime, oldTime);
    fs.utimesSync(pidPath, oldTime, oldTime);

    const status = isWatcherLive(tmp);
    assert.deepEqual(status, { live: true, pid: process.pid });
  });
});

test("isWatcherLive returns live:false for a dead PID and a stale heartbeat", () => {
  withTempDir((tmp) => {
    const pidPath = path.join(tmp, ".watch.pid");
    const hbPath = path.join(tmp, ".watch-heartbeat");
    fs.writeFileSync(pidPath, "999999\n", "utf-8");
    fs.writeFileSync(hbPath, String(Date.now() - 60_000), "utf-8");
    const oldTime = new Date(Date.now() - 60_000);
    fs.utimesSync(hbPath, oldTime, oldTime);

    const status = isWatcherLive(tmp);
    assert.deepEqual(status, { live: false, pid: null });
  });
});

test("ensureWatcherRunning does not spawn when .watch.pid holds a live PID with a stale heartbeat", () => {
  withTempDir((tmp) => {
    const pidPath = path.join(tmp, ".watch.pid");
    const hbPath = path.join(tmp, ".watch-heartbeat");
    const fakeRun = path.join(tmp, "should-not-run.mjs");
    const marker = path.join(tmp, "spawned.txt");
    fs.writeFileSync(fakeRun, `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(marker)}, "ran");\n`, "utf-8");

    fs.writeFileSync(pidPath, `${process.pid}\n`, "utf-8");
    fs.writeFileSync(hbPath, String(Date.now() - 60_000), "utf-8");
    const oldTime = new Date(Date.now() - 60_000);
    fs.utimesSync(hbPath, oldTime, oldTime);
    fs.utimesSync(pidPath, oldTime, oldTime);

    const res = ensureWatcherRunning(tmp, { runBin: fakeRun });
    assert.equal(res.started, false);
    assert.equal(res.live, true);
    assert.equal(res.pid, process.pid);
    assert.equal(fs.existsSync(marker), false);
  });
});

test("second foreground `run --watch` exits 0 quickly while the first watcher is still running", () => {
  withTempDir((tmp) => {
    const pidPath = path.join(tmp, ".watch.pid");
    const hbPath = path.join(tmp, ".watch-heartbeat");
    fs.writeFileSync(pidPath, `${process.pid}\n`, "utf-8");
    fs.writeFileSync(hbPath, "keep-me", "utf-8");

    const started = Date.now();
    const res = spawnSync(process.execPath, [RUN_BIN, "run", "--watch"], {
      cwd: REPO,
      env: { ...process.env, FACTORY_HOME: REPO, FACTORY_JOBS_DIR: tmp },
      encoding: "utf-8",
      timeout: 5000,
    });
    const elapsed = Date.now() - started;

    assert.equal(res.status, 0, res.stderr);
    assert.ok(res.stderr.includes(`watcher already running (pid ${process.pid})`), res.stderr);
    assert.ok(elapsed < 4000, `expected quick exit, took ${elapsed}ms`);
    assert.equal(fs.readFileSync(pidPath, "utf-8").trim(), String(process.pid));
    assert.equal(fs.readFileSync(hbPath, "utf-8"), "keep-me");
  });
});

test("startWatchHeartbeat keeps .watch-heartbeat fresh while async work is running", async () => {
  await withTempDir(async (tmp) => {
    const hb = startWatchHeartbeat(tmp, { intervalMs: 60 });
    try {
      const initial = fs.statSync(hb.path).mtimeMs;
      // Simulate a long async stage blocking runOnce()
      await new Promise((r) => setTimeout(r, 220));
      const updated = fs.statSync(hb.path).mtimeMs;
      assert.ok(updated > initial, `expected heartbeat mtime to advance (${updated} > ${initial})`);
      assert.ok(Date.now() - updated < 15_000);
    } finally {
      hb.stop();
    }
  });
});

test("computeFactoryFingerprint tracks changes and ensureWatcherRunning replaces stale watcher", () => {
  withTempDir((tmp) => {
    const factoryDir = path.join(tmp, "factory");
    const jobsDir = path.join(tmp, "jobs");
    fs.mkdirSync(path.join(factoryDir, "bin"), { recursive: true });
    fs.mkdirSync(path.join(factoryDir, "lib"), { recursive: true });
    fs.mkdirSync(jobsDir, { recursive: true });
    fs.writeFileSync(path.join(factoryDir, "config.json"), '{"v":1}\n', "utf-8");
    fs.writeFileSync(path.join(factoryDir, "bin", "run"), "// run v1\n", "utf-8");
    fs.writeFileSync(path.join(factoryDir, "lib", "adapters.mjs"), "export const v = 1;\n", "utf-8");

    const fp1 = computeFactoryFingerprint(factoryDir);
    fs.writeFileSync(path.join(factoryDir, "lib", "adapters.mjs"), "export const v = 22;\n", "utf-8");
    const fp2 = computeFactoryFingerprint(factoryDir);
    assert.notEqual(fp1, fp2);

    const fakeRun = path.join(tmp, "fake-run.mjs");
    fs.writeFileSync(fakeRun, "setInterval(() => {}, 1000);\n", "utf-8");

    const oldChild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    let newPid = null;
    try {
      fs.writeFileSync(path.join(jobsDir, ".watch.pid"), `${oldChild.pid}\n`, "utf-8");
      fs.writeFileSync(path.join(jobsDir, ".watch.version"), `${fp1}\n`, "utf-8");

      const res = ensureWatcherRunning(jobsDir, { runBin: fakeRun, factoryDir });
      newPid = res.pid;
      assert.equal(res.started, true);
      assert.equal(res.restarted, true);
      assert.equal(res.replaced_pid, oldChild.pid);
      assert.notEqual(newPid, oldChild.pid);
      assert.equal(fs.readFileSync(path.join(jobsDir, ".watch.pid"), "utf-8").trim(), String(newPid));
      assert.equal(fs.readFileSync(path.join(jobsDir, ".watch.version"), "utf-8").trim(), fp2);
    } finally {
      try { process.kill(oldChild.pid, "SIGKILL"); } catch {}
      if (newPid) {
        try { process.kill(newPid, "SIGTERM"); } catch {}
      }
    }
  });
});
