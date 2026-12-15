import fs from "node:fs";
import path from "node:path";
import { readRoutingEvents } from "./logging.mjs";

const template = fs.readFileSync(new URL("../pr-template.md", import.meta.url), "utf8");
const cell = value => String(value || "—").replaceAll("|", "&#124;").replace(/\s+/g, " ");

export function prDescription(job, dir, siblings = []) {
  function read(name) {
    const file = path.join(dir, name);
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  }
  const round = name => read(`round-${job.round}/${name}.md`);
  const report = read("build.md");
  const section = name => report.split(`## ${name}\n`)[1]?.split(/^## /m)[0].trim();
  const events = readRoutingEvents(dir).filter(e => e.status === "ok");
  function stage(role, outcome) {
    const event = events.findLast(e => e.role === role);
    const effort = event?.effort_applied || event?.effort;
    return [cell(event?.provider), cell(event?.model), effort ? `\`${cell(effort)}\`` : "—",
      outcome || (event ? "Completed" : "⏭️ N/A")];
  }
  function review(role) {
    const verdict = /^VERDICT: (PASS|CHANGES)\b/.exec(round(`review-${role}`))?.[1];
    if (!verdict) return ["—", "—", "—", job.agents?.reviewers?.[role] ? "Not recorded" : "⏭️ N/A"];
    return stage(`reviewer-${role}`, verdict === "PASS" ? "✅ PASS" : "⚠️ CHANGES");
  }
  const design = ["ui", "ux"].filter(r => job.agents?.reviewers?.[r] || round(`review-${r}`));
  const rows = design.map(review);
  const designRow = rows.length ? rows[0].map((_, i) =>
    rows.map((row, j) => (i === 3 ? design[j].toUpperCase() + " " : "") + row[i]).join("<br>")
  ) : review("ui");
  const evidence = section("PR evidence") || "";
  function check(name) {
    const match = evidence.match(new RegExp(`^${name}: (PASS|FAIL) (.+)$`, "m"));
    return match ? `${match[1] === "PASS" ? "✅" : "❌"} | ${cell(match[2])}` : "— | Not recorded";
  }
  const gate = /^GATE: (PASS|FAIL)\b/.exec(round("checks"))?.[1];
  const values = {
    summary: section("PR summary") || job.title,
    ceremony: job.ceremony?.level || "unknown",
    refs: [job.issue ? `Closes #${job.issue}` : `\`${job.id}\``, ...siblings].join(" · "),
    changes: section("PR changes") || section("Summary") || `- **Implementation:** ${job.title}`,
    lint: check("Lint / Typecheck"), tests: check("Tests"),
    gate: gate ? `${gate === "PASS" ? "✅" : "❌"} | Factory gate, round ${job.round}` : "— | Not recorded",
    skills: evidence.match(/^Skills: (.+)$/m)?.[1] || "Not recorded",
    plan: stage("spec-writer").join(" | "), build: stage("builder").join(" | "),
    code: review("code").join(" | "), security: review("security").join(" | "),
    design: designRow.join(" | "),
  };
  return template.replace(/{{(\w+)}}/g, (_, key) => values[key]);
}
