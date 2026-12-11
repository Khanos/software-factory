import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function expandHome(p) {
  if (!p) return p;
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return p;
}

export function resolveFactoryHome() {
  const envHome = (process.env.FACTORY_HOME || "").trim();
  if (envHome) return path.resolve(expandHome(envHome));
  return path.resolve(__dirname, "..", "..");
}

export function resolveJobsDir({ cwd = process.cwd(), factoryHome = null } = {}) {
  const envJobs = (process.env.FACTORY_JOBS_DIR || "").trim();
  if (envJobs) return path.resolve(expandHome(envJobs));
  const here = path.resolve(cwd);
  const home = path.resolve(factoryHome || resolveFactoryHome());
  if (fs.existsSync(path.join(here, "factory", "config.json"))) {
    return path.join(here, "factory", "jobs");
  }
  return path.join(home, "jobs");
}

export function isGitRepo(dirPath) {
  return fs.existsSync(path.join(dirPath, ".git"));
}

export function detectBaseBranch(repoPath, fallback = "main") {
  try {
    const out = execFileSync("git", ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], {
      cwd: repoPath,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (out) return out.includes("/") ? out.split("/", 2)[1] : out;
  } catch {}
  try {
    const out = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd: repoPath,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (out && out !== "HEAD") return out;
  } catch {}
  return fallback;
}

function repoEntry(rawPath, defaultBase = "main") {
  const resolved = path.resolve(expandHome(rawPath));
  return {
    name: path.basename(resolved),
    path: resolved,
    base_branch: isGitRepo(resolved) ? detectBaseBranch(resolved, defaultBase) : defaultBase,
    pr_url: null,
    status: "pending",
  };
}

export function discoverTargetRepos({ repoArgs = null, cwd = process.cwd(), defaultBase = "main" } = {}) {
  if (repoArgs && repoArgs.length > 0) {
    const seen = new Set();
    const out = [];
    for (const raw of repoArgs) {
      const resolved = path.resolve(expandHome(raw));
      if (!seen.has(resolved)) {
        seen.add(resolved);
        out.push(repoEntry(resolved, defaultBase));
      }
    }
    return out;
  }
  const here = path.resolve(cwd);
  if (isGitRepo(here)) return [repoEntry(here, defaultBase)];

  if (!fs.existsSync(here)) return [];
  const entries = fs.readdirSync(here, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  const out = [];
  for (const ent of entries) {
    if (!ent.isDirectory() || ent.name.startsWith(".")) continue;
    const child = path.join(here, ent.name);
    if (isGitRepo(child)) out.push(repoEntry(child, defaultBase));
  }
  return out;
}

export function resolveRepoScript(repoPath, scriptName, factoryHome = null) {
  const home = factoryHome || resolveFactoryHome();
  const candidates = [
    path.join(repoPath, ".factory", scriptName),
    path.join(repoPath, "factory", scriptName),
    path.join(home, "factory", scriptName),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  }
  return candidates[candidates.length - 1];
}

export function jobWorktreePath(jobDir, repoName) {
  return path.join(jobDir, "worktrees", repoName);
}

export function atomicWriteText(filePath, text) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, text, "utf-8");
  fs.renameSync(tmp, filePath);
}
