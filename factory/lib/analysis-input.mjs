import fs from "node:fs";
import path from "node:path";
import { expandHome, discoverTargetRepos } from "./paths.mjs";

export async function analysisInput(input, execFileAsync) {
  const workspace = expandHome(String(input.workspace || "").trim());
  if (!path.isAbsolute(workspace) || !fs.statSync(workspace, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error("Enter an absolute repository or workspace directory.");
  }
  const root = fs.realpathSync(workspace);
  const repos = discoverTargetRepos({ cwd: root }).map(repo => repo.path);
  if (!repos.length) throw new Error("No Git repositories found in this workspace.");
  const parts = [String(input.body || "").trim()];
  let title = String(input.title || "").trim() || parts[0].split("\n")[0].slice(0, 80);
  const source = String(input.source || "").trim();
  if (source) {
    const file = fs.realpathSync(path.resolve(root, expandHome(source)));
    const relative = path.relative(root, file);
    if (relative === ".." || relative.startsWith("../")) throw new Error("Path must be inside the workspace.");
    const stat = fs.statSync(file);
    if (stat.isDirectory()) {
      parts.push("Inspect this workspace directory: " + file);
    } else {
      if (!stat.isFile() || stat.size > 200 * 1024) throw new Error("Choose a text file under 200 KiB.");
      const text = new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(file));
      if (text.includes("\0")) throw new Error("Binary files are unsupported.");
      parts.push("## Workspace file: " + relative + "\n" + text);
    }
    title ||= path.basename(file);
  }
  const jira = String(input.jira || "").trim();
  if (jira) {
    const key = /^(?:https:\/\/[^/]+\/browse\/)?([A-Z][A-Z0-9_]*-\d+)(?:[?#].*)?$/i.exec(jira)?.[1]?.toUpperCase();
    if (!key) throw new Error("Use a Jira key or a /browse/ ticket URL.");
    const result = await execFileAsync("acli", ["jira", "workitem", "view", key], { timeout: 15000 });
    const ticket = result.status ? "" : result.stdout.trim();
    parts.push("## Jira: " + jira + "\n" + (ticket || "Ticket content unavailable locally. Retrieve through the connected Jira integration."));
    title ||= key;
  }
  if (Array.isArray(input.files)) {
    for (const file of input.files) {
      if (!file?.name || typeof file.text !== "string" || !file.text.trim() || file.text.includes("\0")) {
        throw new Error("Upload non-empty UTF-8 text files.");
      }
      parts.push("## Attachment: " + file.name + "\n" + file.text);
      title ||= file.name;
    }
  }
  const body = parts.filter(Boolean).join("\n\n");
  if (!title) throw new Error("Describe the decision or add a source.");
  if (Buffer.byteLength(body) > 200 * 1024) throw new Error("Combined context exceeds 200 KiB.");
  return { title: title.slice(0, 160), body, repos };
}
