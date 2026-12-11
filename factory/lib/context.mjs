import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { atomicWriteText, resolveFactoryHome, resolveRepoScript } from "./paths.mjs";

function defaultGit(repo, ...args) {
  const res = spawnSync("git", args, { cwd: repo, encoding: "utf-8" });
  return [res.status ?? 1, (res.stdout || "").trim(), (res.stderr || "").trim()];
}

function defaultRunIndex(script, repo, outputPath) {
  const res = spawnSync("bash", [script], {
    cwd: repo,
    env: { ...process.env, FACTORY_CONTEXT_OUT: outputPath },
    encoding: "utf-8",
  });
  return [res.status ?? 1, res.stdout || "", res.stderr || ""];
}

export function resolveContextHash(repo, baseBranch = "main", { gitFn = defaultGit } = {}) {
  let [rc, out] = gitFn(repo, "rev-parse", `origin/${baseBranch}`);
  if (rc === 0 && out) return out;
  [rc, out] = gitFn(repo, "rev-parse", "HEAD");
  if (rc === 0 && out) return out;
  return null;
}

export function ensureRepoContext(
  repo,
  jobsDir,
  config,
  { gitFn = defaultGit, runIndexFn = defaultRunIndex } = {},
) {
  const ctxCfg = config?.context || {};
  const script = path.join(repo, ctxCfg.index_script || "factory/index.sh");
  const outputPath = path.join(jobsDir, ".repo-context.md");
  const hashPath = path.join(jobsDir, ".context-hash");
  const baseBranch = String(config?.base_branch || "main");

  const currentHash = resolveContextHash(repo, baseBranch, { gitFn });
  if (!currentHash) return { indexed: false, skipped: true, reason: "no git hash", hash: null, output: outputPath };

  const cachedHash = fs.existsSync(hashPath) ? fs.readFileSync(hashPath, "utf-8").trim() : "";
  if (cachedHash === currentHash && fs.existsSync(outputPath)) {
    return { indexed: false, skipped: true, reason: "hash unchanged", hash: currentHash, output: outputPath };
  }
  if (!fs.existsSync(script)) {
    return { indexed: false, skipped: true, reason: "index.sh missing", hash: currentHash, output: outputPath };
  }
  const [rc, , stderr] = runIndexFn(script, repo, outputPath);
  if (rc !== 0) return { indexed: false, skipped: false, error: stderr || `exit ${rc}`, hash: currentHash, output: outputPath };

  atomicWriteText(hashPath, currentHash + "\n");
  return { indexed: true, skipped: false, hash: currentHash, output: outputPath };
}

export function ensureReposContext(
  targetRepos,
  jobsDir,
  config,
  { factoryHome = null, gitFn = defaultGit, runIndexFn = defaultRunIndex } = {},
) {
  const home = factoryHome || resolveFactoryHome();
  const hashesPath = path.join(jobsDir, ".context-hashes.json");
  let savedHashes = {};
  if (fs.existsSync(hashesPath)) {
    try {
      savedHashes = JSON.parse(fs.readFileSync(hashesPath, "utf-8"));
    } catch {}
  }

  const results = [];
  const sections = [];
  let anyIndexed = false;

  for (const repoInfo of targetRepos) {
    const repoPath = repoInfo.path;
    const name = repoInfo.name || path.basename(repoPath);
    const baseBranch = String(repoInfo.base_branch || config?.base_branch || "main");
    const perRepoOut = path.join(jobsDir, `.repo-context-${name}.md`);
    const currentHash = resolveContextHash(repoPath, baseBranch, { gitFn });
    if (!currentHash) {
      results.push({ repo: name, indexed: false, skipped: true, hash: null });
      continue;
    }
    if (savedHashes[repoPath] === currentHash && fs.existsSync(perRepoOut)) {
      results.push({ repo: name, indexed: false, skipped: true, hash: currentHash, output: perRepoOut });
    } else {
      const script = resolveRepoScript(repoPath, "index.sh", home);
      if (!fs.existsSync(script)) {
        results.push({ repo: name, indexed: false, skipped: true, hash: currentHash });
        continue;
      }
      const [rc, , err] = runIndexFn(script, repoPath, perRepoOut);
      if (rc === 0) {
        savedHashes[repoPath] = currentHash;
        anyIndexed = true;
        results.push({ repo: name, indexed: true, skipped: false, hash: currentHash, output: perRepoOut });
      } else {
        results.push({ repo: name, indexed: false, skipped: false, error: err || `exit ${rc}`, hash: currentHash });
      }
    }
    if (fs.existsSync(perRepoOut)) {
      sections.push(`## Repository: ${name} (\`${repoPath}\`)\n\n${fs.readFileSync(perRepoOut, "utf-8").trim()}`);
    }
  }

  if (anyIndexed) atomicWriteText(hashesPath, JSON.stringify(savedHashes, null, 2) + "\n");
  if (sections.length) {
    atomicWriteText(path.join(jobsDir, ".repo-context.md"), `# Multi-Repo Context Map\n\n${sections.join("\n\n")}\n`);
  }
  return results;
}
