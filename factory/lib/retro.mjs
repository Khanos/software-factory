import fs from "node:fs";
import path from "node:path";

import { extractArtifactBlock } from "./decisions.mjs";

const ADR_NUM_RE = /^ADR-(\d{4})-.*\.md$/;

export function shouldRunRetro(job, jobDir) {
  if (fs.existsSync(path.join(jobDir, "grill-decisions.md"))) return true;
  if (Number(job?.round || 0) >= 2) return true;
  if (fs.existsSync(jobDir)) {
    for (const name of fs.readdirSync(jobDir)) {
      if (name.startsWith("feedback-") && name.endsWith(".md")) return true;
    }
  }
  return false;
}

function slugify(text) {
  const words = (String(text || "").toLowerCase().match(/[a-z0-9]+/g) || []).slice(0, 5);
  return words.join("-") || "decision";
}

export function nextAdrFilename(adrDir, slug) {
  let maxNum = 0;
  if (fs.existsSync(adrDir)) {
    for (const name of fs.readdirSync(adrDir)) {
      const m = ADR_NUM_RE.exec(name);
      if (m) maxNum = Math.max(maxNum, Number(m[1]));
    }
  }
  return `ADR-${String(maxNum + 1).padStart(4, "0")}-${slugify(slug)}.md`;
}

function normalizeLesson(line) {
  return line.trim().replace(/^[-*+]\s+/, "").replace(/\s+/g, " ").toLowerCase();
}

export function appendUniqueLessons(lessonsPath, lessonsMarkdown) {
  const incoming = lessonsMarkdown
    .split("\n")
    .filter((l) => /^\s*[-*+]\s+\S/.test(l))
    .map((l) => l.trim().replace(/^[-*+]\s+/, ""));
  if (!incoming.length) return [];

  const existingText = fs.existsSync(lessonsPath) ? fs.readFileSync(lessonsPath, "utf-8") : "";
  const seen = new Set(
    existingText
      .split("\n")
      .filter((l) => /^\s*[-*+]\s+\S/.test(l))
      .map(normalizeLesson),
  );

  const added = [];
  for (const item of incoming) {
    const norm = normalizeLesson(item);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      added.push(item);
    }
  }
  if (!added.length) return [];

  fs.mkdirSync(path.dirname(lessonsPath), { recursive: true });
  const header = existingText.trim() ? existingText.trimEnd() + "\n" : "# Lessons Learned\n\n";
  const newLines = added.map((item) => `- ${item}\n`).join("");
  fs.writeFileSync(lessonsPath, header + newLines, "utf-8");
  return added;
}

export function applyRetroOutputs(repo, config, job, jobDir, retroReport) {
  const retroPath = path.join(jobDir, "retro.md");
  fs.writeFileSync(retroPath, retroReport.trim() + "\n", "utf-8");

  const retroCfg = config?.retro || {};
  const writeToRepo = retroCfg.write_to_repo !== false;
  const adrDir = path.join(repo, retroCfg.adr_dir || "docs/adr");
  const lessonsFile = path.join(repo, retroCfg.lessons_file || "docs/lessons-learned.md");

  let adrPath = null;
  const adrContent = extractArtifactBlock(retroReport, "adr");
  if (adrContent) {
    const slug = job.title || job.id || "decision";
    if (writeToRepo) {
      try {
        fs.mkdirSync(adrDir, { recursive: true });
        adrPath = path.join(adrDir, nextAdrFilename(adrDir, slug));
        fs.writeFileSync(adrPath, adrContent, "utf-8");
      } catch {
        adrPath = path.join(jobDir, "adr.md");
        fs.writeFileSync(adrPath, adrContent, "utf-8");
      }
    } else {
      adrPath = path.join(jobDir, "adr.md");
      fs.writeFileSync(adrPath, adrContent, "utf-8");
    }
  }

  let addedLessons = [];
  const lessonsContent = extractArtifactBlock(retroReport, "lessons");
  if (lessonsContent) {
    const target = writeToRepo ? lessonsFile : path.join(jobDir, "lessons-learned.md");
    try {
      addedLessons = appendUniqueLessons(target, lessonsContent);
    } catch {
      addedLessons = appendUniqueLessons(path.join(jobDir, "lessons-learned.md"), lessonsContent);
    }
  }

  return { retro_path: retroPath, adr_path: adrPath, added_lessons: addedLessons };
}
