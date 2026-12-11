import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { ensureRepoContext, ensureReposContext } from "../factory/lib/context.mjs";
import { extractArtifactBlock, extractDecisionsBlock, stripDecisionsBlock } from "../factory/lib/decisions.mjs";
import { buildStagePrompt, executeStage, FactoryError, validateReport } from "../factory/lib/orchestrator.mjs";
import { appendUniqueLessons, applyRetroOutputs, shouldRunRetro } from "../factory/lib/retro.mjs";
import { resolveStage } from "../factory/lib/router.mjs";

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
