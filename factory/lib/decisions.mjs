import fs from "node:fs";
import path from "node:path";

import { utcNowIso } from "./logging.mjs";
import { atomicWriteText } from "./paths.mjs";

export const DEFAULT_AXES = [
  { key: "ux", name: "User experience" },
  { key: "correct", name: "Technical correctness" },
  { key: "risk", name: "Risk" },
  { key: "cost", name: "Cost" },
];
export const VALID_LEVELS = new Set(["skim", "check", "careful", "yours"]);
export const VALID_RATINGS = new Set(["good", "mixed", "poor", "na"]);

const DECISIONS_FENCE_RE = /(?:^|\n)```json[ \t]+decisions[ \t]*\n([\s\S]*?)\n```[ \t]*(?=\n|$)/;
const VISUAL_FENCE_RE = /(?:^|\n)```html[ \t]+visual[ \t]*\n([\s\S]*?)\n```[ \t]*(?=\n|$)/;
const EXPLORE_FENCE_RE = /(?:^|\n)```json[ \t]+explore[ \t]*\n([\s\S]*?)\n```[ \t]*(?=\n|$)/;

export class DecisionSchemaError extends Error {
  constructor(message) {
    super(message);
    this.name = "DecisionSchemaError";
  }
}

export function validateDecisionsPayload(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new DecisionSchemaError("decisions block must be a JSON object");
  }
  let axisKeys;
  if (payload.axes !== undefined && payload.axes !== null) {
    if (!Array.isArray(payload.axes) || !payload.axes.length) {
      throw new DecisionSchemaError("axes must be a non-empty list");
    }
    axisKeys = new Set();
    for (const axis of payload.axes) {
      if (!axis || typeof axis !== "object" || !String(axis.key || "").trim() || !String(axis.name || "").trim()) {
        throw new DecisionSchemaError("each axis requires non-blank key and name");
      }
      if (axisKeys.has(axis.key)) throw new DecisionSchemaError(`duplicate axis key: ${axis.key}`);
      axisKeys.add(axis.key);
    }
  } else {
    axisKeys = new Set(DEFAULT_AXES.map((a) => a.key));
  }

  if (payload.terms !== undefined && payload.terms !== null) {
    if (!Array.isArray(payload.terms)) throw new DecisionSchemaError("terms must be a list");
    for (const term of payload.terms) {
      if (!term || typeof term !== "object" || typeof term.term !== "string" || typeof term.def !== "string") {
        throw new DecisionSchemaError("each term requires string term and def");
      }
    }
  }

  const questions = payload.questions ?? [];
  if (!Array.isArray(questions)) throw new DecisionSchemaError("questions must be a list");
  const seenIds = new Set();
  for (const q of questions) {
    if (!q || typeof q !== "object") throw new DecisionSchemaError("each question must be an object");
    if (typeof q.id !== "string" || !q.id.trim()) throw new DecisionSchemaError("each question requires a non-blank id");
    if (seenIds.has(q.id)) throw new DecisionSchemaError(`duplicate question id: ${q.id}`);
    seenIds.add(q.id);
    if (typeof q.title !== "string" || !q.title.trim()) throw new DecisionSchemaError(`question ${q.id} requires a non-blank title`);

    if (q.level !== undefined && q.level !== null) {
      if (!VALID_LEVELS.has(q.level)) throw new DecisionSchemaError(`question ${q.id} has invalid level: ${q.level}`);
      if (typeof q.levelReason !== "string" || !q.levelReason.trim()) {
        throw new DecisionSchemaError(`question ${q.id} requires a non-blank levelReason`);
      }
    }

    const options = q.options ?? [];
    if (!Array.isArray(options)) throw new DecisionSchemaError(`question ${q.id} options must be a list`);
    const optionKeys = new Set();
    for (const opt of options) {
      if (!opt || typeof opt !== "object" || !String(opt.k || "").trim() || !String(opt.text || "").trim()) {
        throw new DecisionSchemaError(`question ${q.id} option requires non-blank k and text`);
      }
      optionKeys.add(opt.k);
      if (opt.scope !== undefined && opt.scope !== null && typeof opt.scope !== "string") {
        throw new DecisionSchemaError(`question ${q.id} option ${opt.k} scope must be a string`);
      }
      if (opt.impact !== undefined && opt.impact !== null && typeof opt.impact !== "string") {
        throw new DecisionSchemaError(`question ${q.id} option ${opt.k} impact must be a string`);
      }
      if (q.level === "yours" && opt.ratings && Object.keys(opt.ratings).length > 0) {
        throw new DecisionSchemaError(`question ${q.id} is level 'yours' and must not include ratings`);
      }
      if (opt.ratings !== undefined && opt.ratings !== null) {
        if (typeof opt.ratings !== "object" || Array.isArray(opt.ratings)) {
          throw new DecisionSchemaError(`question ${q.id} option ${opt.k} ratings must be an object`);
        }
        for (const [rk, rv] of Object.entries(opt.ratings)) {
          if (!axisKeys.has(rk)) throw new DecisionSchemaError(`question ${q.id} option ${opt.k} has unknown axis ${rk}`);
          if (!VALID_RATINGS.has(rv)) throw new DecisionSchemaError(`question ${q.id} option ${opt.k} has invalid rating ${rv}`);
        }
      }
    }

    if (!q.rec || typeof q.rec !== "object" || typeof q.rec.why !== "string" || !q.rec.why.trim()) {
      throw new DecisionSchemaError(`question ${q.id} requires rec with non-blank why`);
    }
    if (options.length > 0) {
      if (q.multi) {
        if (!Array.isArray(q.rec.options) || !q.rec.options.every((o) => optionKeys.has(o))) {
          throw new DecisionSchemaError(`question ${q.id} multi rec.options must reference valid option keys`);
        }
      } else if (!optionKeys.has(q.rec.option)) {
        throw new DecisionSchemaError(`question ${q.id} rec.option must reference a valid option key`);
      }
    }
  }
  return payload;
}

export function extractDecisionsBlock(markdown) {
  const match = DECISIONS_FENCE_RE.exec(markdown);
  if (!match) return null;
  let payload;
  try {
    payload = JSON.parse(match[1].trim());
  } catch (err) {
    throw new DecisionSchemaError(`invalid decisions JSON: ${err.message}`);
  }
  return validateDecisionsPayload(payload);
}

export function stripDecisionsBlock(markdown) {
  return markdown.replace(DECISIONS_FENCE_RE, "").replace(/\n{3,}/g, "\n\n").trim();
}

export function extractArtifactBlock(markdown, tag) {
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(?:^|\\n)\`\`\`(?:markdown|md)[ \\t]+${escaped}[ \\t]*\\n([\\s\\S]*?)\\n\`\`\`[ \\t]*(?=\\n|$)`);
  const match = re.exec(markdown);
  if (!match) return null;
  const content = match[1].trim();
  return content ? `${content}\n` : null;
}

export function extractPlanPhases(planMd) {
  const text = String(planMd || "");
  const phases = [];
  const re = /^##\s+Phase\s+(\d+)\s*[:\-—]\s*(.+?)\s*$/gim;
  let match;
  while ((match = re.exec(text)) !== null) {
    const id = Number(match[1]);
    const title = match[2].trim();
    if (Number.isInteger(id) && id > 0 && title) {
      phases.push({ id, title, status: "pending", commit: null, gate: null });
    }
  }
  if (!phases.length) {
    return [{ id: 1, title: "Implementation", status: "pending", commit: null, gate: null }];
  }
  return phases.map((p, idx) => ({ ...p, id: idx + 1 }));
}

export function extractVisualHtml(markdown) {
  const match = VISUAL_FENCE_RE.exec(markdown);
  if (!match) return null;
  const html = match[1].trim();
  return html || null;
}

export function extractExploreBlock(markdown) {
  const match = EXPLORE_FENCE_RE.exec(markdown);
  if (!match) return null;
  let payload;
  try {
    payload = JSON.parse(match[1].trim());
  } catch (err) {
    throw new DecisionSchemaError(`invalid explore JSON: ${err.message}`);
  }
  if (!payload || typeof payload !== "object") throw new DecisionSchemaError("explore block must be a JSON object");
  if (!["explore", "thread"].includes(payload.mode)) throw new DecisionSchemaError("explore block mode must be 'explore' or 'thread'");
  if (typeof payload.q !== "string" || !payload.q.trim()) throw new DecisionSchemaError("explore block requires non-blank q");
  if (payload.mode === "explore") {
    if (!Array.isArray(payload.rows) || !payload.rows.length) throw new DecisionSchemaError("explore mode requires non-empty rows");
  } else if (typeof payload.reply !== "string" || !payload.reply.trim()) {
    throw new DecisionSchemaError("thread mode requires non-blank reply");
  }
  return payload;
}

function formatAnswer(q) {
  const ans = q.answer || {};
  if (ans.kind === "text") return String(ans.text || "").trim();
  if (Array.isArray(ans.options) && ans.options.length) {
    const chosen = new Set(ans.options);
    const parts = (q.options || []).filter((o) => chosen.has(o.k)).map((o) => `${o.k}: ${o.text}`);
    return parts.length ? parts.join("; ") : ans.options.join(", ");
  }
  if (ans.option) {
    const opt = (q.options || []).find((o) => o.k === ans.option);
    return opt ? `${opt.k}: ${opt.text}` : String(ans.option);
  }
  return "(unanswered)";
}

export function renderGrillDecisionsMd(grillState, issueNumber, issueTitle) {
  const axes = grillState.axes || DEFAULT_AXES;
  const questions = grillState.questions || [];
  const terms = grillState.terms || [];
  const answered = questions.filter((q) => q.status === "answered");
  const durable = answered.filter((q) => q.durable);
  const routine = answered.filter((q) => !q.durable);
  const deferred = questions.filter((q) => q.status === "deferred");

  const lines = [
    `# Grill Decisions: ${issueTitle}`,
    "",
    `> Issue #${issueNumber}: ${issueTitle}`,
    "",
    "## Summary",
    `- Settled ${answered.length} decision(s) (${durable.length} locked, ${routine.length} routine) and deferred ${deferred.length}.`,
  ];
  if (terms.length) lines.push(`- Defined ${terms.length} domain term(s).`);
  if (grillState.skipped) lines.push("- Grill was skipped by the operator; spec-writer proceeds directly from intake scope.");

  if (terms.length) {
    lines.push("", "## Terms", "");
    for (const t of terms) {
      const avoid = (t.avoid || []).join(", ");
      lines.push(`- **${t.term}**: ${t.def}${avoid ? ` *Avoid:* ${avoid}.` : ""}`);
    }
  }

  if (durable.length) {
    lines.push("", "## Locked decisions");
    for (const q of durable) {
      lines.push("", `### ${q.id.toUpperCase()}: ${q.title}`, "", `**Decision:** ${formatAnswer(q)}`, "");
      const options = q.options || [];
      if (options.length) {
        lines.push(`| Option | ${axes.map((a) => a.name).join(" | ")} |`);
        lines.push(`|---|${axes.map(() => "---").join("|")}|`);
        const ans = q.answer || {};
        const chosenKeys = new Set(ans.options || (ans.option ? [ans.option] : []));
        for (const opt of options) {
          const label = chosenKeys.has(opt.k) ? `**${opt.k}: ${opt.text}**` : `${opt.k}: ${opt.text}`;
          const ratings = opt.ratings || {};
          const cells = axes.map((a) => (ratings[a.key] && ratings[a.key] !== "na" ? ratings[a.key] : "—"));
          lines.push(`| ${label} | ${cells.join(" | ")} |`);
        }
        lines.push("");
      }
      if (q.rec?.why) lines.push(`Trade-off rationale: ${q.rec.why}`);
    }
  }

  if (routine.length) {
    lines.push("", "## Routine choices", "");
    for (const q of routine) lines.push(`- **${q.title} (${q.id.toUpperCase()}):** ${formatAnswer(q)}`);
  }

  if (deferred.length) {
    lines.push("", "## Deferred", "");
    for (const q of deferred) lines.push(`- **${q.title} (${q.id.toUpperCase()}):** Deferred during grill.`);
  }

  const discussed = questions.filter((q) => Array.isArray(q.thread) && q.thread.length > 0);
  if (discussed.length) {
    lines.push("", "## Discussion notes");
    for (const q of discussed) {
      lines.push("", `### ${q.id.toUpperCase()}: ${q.title}`, "");
      for (const m of q.thread) {
        const who = m.who === "user" ? "User" : "Assistant";
        lines.push(`- **${who}:** ${String(m.text || "").replace(/\s+/g, " ").trim()}`);
      }
    }
  }

  return lines.join("\n").trim() + "\n";
}

export function renderDesignMd(job, jobDir, grillDecisionsMd) {
  const title = job.title || job.id || "Design";
  const targetRepos = job.target_repos || [];
  const invPath = path.join(jobDir, "investigation.md");
  const investigation = fs.existsSync(invPath) ? fs.readFileSync(invPath, "utf-8").trim() : "";

  const lines = [
    `# Design: ${title}`,
    "",
    "## Summary",
    `- Consolidated design document for \`${job.id || "job"}\` bridging Stage 1 (Grill) to Stage 2 (Spec).`,
    `- Target repositories: ${targetRepos.length || 1}.`,
  ];
  if (fs.existsSync(path.join(jobDir, "design-visual.html")) || fs.existsSync(path.join(jobDir, "visual.html"))) {
    lines.push("- Reconciled visual preview exported to `design-visual.html`.");
  }
  lines.push("", "## Target Repositories", "");
  if (targetRepos.length) {
    for (const r of targetRepos) {
      lines.push(`- **${r.name}**: \`${r.path}\` (base: \`${r.base_branch || "main"}\`)`);
    }
  } else {
    lines.push("- Current repository");
  }
  if (investigation) lines.push("", "## Investigation", "", investigation);
  lines.push("", "## Settled Decisions", "", grillDecisionsMd.trim());
  return lines.join("\n").trim() + "\n";
}

export function defaultVisualState(kind = "prototype") {
  return { kind, version: 0, stale: false, drawing: null, queued: [], thread: [] };
}

export function loadGrillState(jobDir) {
  const filePath = path.join(jobDir, "grill.json");
  if (fs.existsSync(filePath)) return JSON.parse(fs.readFileSync(filePath, "utf-8"));
  return {
    agent: { status: "waiting", since: utcNowIso(), handled: 0 },
    note: null,
    terms: [],
    questions: [],
    visual: null,
    superseded: [],
    done: false,
    skipped: false,
  };
}

export function saveGrillState(jobDir, state) {
  atomicWriteText(path.join(jobDir, "grill.json"), JSON.stringify(state, null, 2) + "\n");
}

export function mergeDecisionsIntoGrill(state, payload) {
  if (payload.axes) state.axes = payload.axes;
  if ("note" in payload) state.note = payload.note;
  if ("done" in payload) state.done = Boolean(payload.done);

  state.terms = state.terms || [];
  const termIdx = new Map(state.terms.map((t, i) => [t.term, i]));
  for (const term of payload.terms || []) {
    if (termIdx.has(term.term)) state.terms[termIdx.get(term.term)] = term;
    else {
      termIdx.set(term.term, state.terms.length);
      state.terms.push(term);
    }
  }

  state.questions = state.questions || [];
  const qIdx = new Map(state.questions.map((q, i) => [q.id, i]));
  for (const q of payload.questions || []) {
    if (qIdx.has(q.id)) {
      const cur = state.questions[qIdx.get(q.id)];
      for (const [k, v] of Object.entries(q)) {
        if (!["status", "answer", "thread", "explore"].includes(k)) cur[k] = v;
      }
    } else {
      qIdx.set(q.id, state.questions.length);
      state.questions.push({ status: "open", deps: [], options: [], thread: [], durable: false, updated: false, ...q });
    }
  }
  return state;
}

export function shouldGrill(job, { issueLabels = null, grillLabel = "factory:grill" } = {}) {
  const intake = job?.intake || {};
  if (intake.risk === "high" || intake.complexity === "high") return true;
  const labels = new Set(issueLabels ?? job?.issue_labels ?? []);
  return labels.has(grillLabel);
}
