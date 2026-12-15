import fs from "node:fs";
import path from "node:path";

import { normalizeCeremonyLevel } from "./ceremony.mjs";
import {
  defaultVisualState,
  extractDecisionsBlock,
  extractExploreBlock,
  extractVisualHtml,
  loadGrillState,
  mergeDecisionsIntoGrill,
  saveGrillState,
} from "./decisions.mjs";
import { utcNowIso } from "./logging.mjs";
import { atomicWriteText } from "./paths.mjs";

export function readPendingEvents(jobDir, handledSeq) {
  const filePath = path.join(jobDir, "events.jsonl");
  if (!fs.existsSync(filePath)) return [];
  const pending = [];
  for (const raw of fs.readFileSync(filePath, "utf-8").split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    try {
      const ev = JSON.parse(line);
      if (Number(ev.seq || 0) > handledSeq) pending.push(ev);
    } catch {}
  }
  return pending;
}

export function hasPendingEvents(jobsDir) {
  if (!fs.existsSync(jobsDir)) return false;
  for (const ent of fs.readdirSync(jobsDir, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    const folder = path.join(jobsDir, ent.name);
    const jobFile = path.join(folder, "job.json");
    if (!fs.existsSync(jobFile) || !fs.existsSync(path.join(folder, "events.jsonl"))) continue;
    try {
      const handled = Number(JSON.parse(fs.readFileSync(jobFile, "utf-8")).events_handled || 0);
      if (readPendingEvents(folder, handled).length > 0) return true;
    } catch {}
  }
  return false;
}

export function readPendingRequests(jobsDir) {
  const cursorPath = path.join(jobsDir, ".requests-handled");
  let handled = 0;
  if (fs.existsSync(cursorPath)) {
    handled = Number(fs.readFileSync(cursorPath, "utf-8").trim() || "0") || 0;
  }
  const reqPath = path.join(jobsDir, "requests.jsonl");
  if (!fs.existsSync(reqPath)) return [handled, []];
  const pending = [];
  for (const raw of fs.readFileSync(reqPath, "utf-8").split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    try {
      const ev = JSON.parse(line);
      if (Number(ev.seq || 0) > handled) pending.push(ev);
    } catch {}
  }
  return [handled, pending];
}

export function hasPendingRequests(jobsDir) {
  const [, pending] = readPendingRequests(jobsDir);
  return pending.length > 0;
}

export function drainGlobalRequests(jobsDir, { createIssueFn }) {
  let [handled, pending] = readPendingRequests(jobsDir);
  if (!pending.length) return { sync_requested: false, started: [], handled };
  let syncRequested = false;
  const started = [];
  for (const req of pending) {
    const seq = Number(req.seq || handled + 1);
    if (req.type === "start") {
      const title = String(req.title || "").trim();
      const body = String(req.body || "").trim();
      const labels = (req.labels || ["factory", "factory:grill"]).map(String).filter(Boolean);
      const ceremony = req.ceremony ? normalizeCeremonyLevel(req.ceremony) : null;
      if (title) {
        createIssueFn(title, body, labels, ceremony, req.repos);
        started.push(title);
        syncRequested = true;
      }
    } else if (req.type === "sync") {
      syncRequested = true;
    }
    handled = seq;
  }
  atomicWriteText(path.join(jobsDir, ".requests-handled"), `${handled}\n`);
  return { sync_requested: syncRequested, started, handled };
}

function formatAnswerText(q, action) {
  if (action.kind === "text") return `${q.id.toUpperCase()} (${q.title || ""}): ${String(action.text || "").trim()}`;
  if (Array.isArray(action.options)) return `${q.id.toUpperCase()} (${q.title || ""}): ${action.options.join(", ")}`;
  return `${q.id.toUpperCase()} (${q.title || ""}): ${action.option || ""}`;
}

function isActionValidForStage(stage, actionType) {
  if (["pr-ready", "merged", "rejected"].includes(stage)) return false;
  if (["finish", "skip"].includes(actionType)) return stage === "grill";
  if (actionType === "continue-phase") return stage === "phase-check";
  if (actionType === "feedback") return stage === "needs-human" || stage === "phase-check";
  if (actionType === "approve" || actionType === "resume-gate") return stage === "needs-human" || stage === "on-hold";
  if (actionType === "hold") return stage !== "on-hold";
  if (actionType === "resume") return stage === "on-hold";
  if (actionType === "switch-provider") return !["pr-ready", "merged", "rejected"].includes(stage);
  if (actionType === "ceremony") return ["intake", "grill", "needs-info"].includes(stage);
  if (actionType === "reject") return ["needs-info", "grill", "phase-check", "needs-human", "on-hold"].includes(stage);
  if (["explore", "thread", "answer", "defer", "reopen"].includes(actionType)) {
    return ["needs-info", "grill", "needs-human"].includes(stage);
  }
  if (["visualize", "visual-feedback"].includes(actionType)) return ["grill", "spec", "needs-human"].includes(stage);
  return false;
}

async function runVisualDraw(jobDir, seq, notes, runRoleFn, compareQuestion = null) {
  let currentNotes = [...notes];
  let currentCompare = compareQuestion;
  while (true) {
    let html = null;
    try {
      const ctx = { notes: currentNotes };
      if (currentCompare) ctx.compare_question = currentCompare;
      const report = await runRoleFn("visualizer", "visual.md", ctx);
      html = extractVisualHtml(report);
    } catch {
      html = null;
    }

    const state = loadGrillState(jobDir);
    const visual = state.visual || defaultVisualState();
    state.visual = visual;
    if (html) {
      atomicWriteText(path.join(jobDir, "visual.html"), html + "\n");
      visual.version = Number(visual.version || 0) + 1;
      visual.at = utcNowIso();
      visual.note = currentCompare ? `v${visual.version}: ${currentCompare.toUpperCase()} A vs B` : `v${visual.version}: updated`;
    }
    const queued = [...(visual.queued || [])];
    if (queued.length) {
      visual.queued = [];
      visual.stale = false;
      visual.drawing = { seq, since: utcNowIso() };
      saveGrillState(jobDir, state);
      currentNotes = queued;
      currentCompare = null;
    } else {
      visual.drawing = null;
      saveGrillState(jobDir, state);
      break;
    }
  }
}

export async function drainJobEvents(
  job,
  jobDir,
  { runRoleFn, jobCmdFn, asyncVisual = false, visualPromises = null },
) {
  let handled = Number(job.events_handled || 0);
  const pending = readPendingEvents(jobDir, handled);
  if (!pending.length) return job;

  let state = loadGrillState(jobDir);
  state.agent = { status: "working", since: utcNowIso(), handled };
  saveGrillState(jobDir, state);

  const pendingVisualDraws = [];

  for (const ev of pending) {
    const seq = Number(ev.seq || handled + 1);
    const at = ev.at || utcNowIso();
    const actions = ev.actions || [];
    let stage = job.stage;

    const invalid = actions.filter((a) => !isActionValidForStage(stage, a.type || ""));
    if (invalid.length && invalid.length === actions.length) {
      state = loadGrillState(jobDir);
      state.superseded = state.superseded || [];
      state.superseded.push({ seq, at, stage, reason: `job already in stage '${stage}'` });
      saveGrillState(jobDir, state);
      handled = seq;
      continue;
    }

    state = loadGrillState(jobDir);
    const qById = new Map((state.questions || []).map((q) => [q.id, q]));
    let grillAnswered = false;
    const needsInfoAnswers = [];
    const needsHumanAnswers = [];
    const visualRequestNotes = [];
    let requestedVisual = false;
    let compareQuestion = null;

    for (const action of actions) {
      const atype = action.type || "";
      if (!isActionValidForStage(stage, atype)) {
        state.superseded = state.superseded || [];
        state.superseded.push({ seq, at, stage, action: atype, reason: `invalid for stage '${stage}'` });
        continue;
      }

      const q = action.q ? qById.get(action.q) : null;
      if (atype === "answer" && q) {
        const ans = { kind: action.kind || "option" };
        for (const k of ["option", "options", "text"]) {
          if (k in action) ans[k] = action[k];
        }
        q.answer = ans;
        q.status = "answered";
        q.updated = false;
        if (state.visual) state.visual.stale = true;
        if (stage === "grill") grillAnswered = true;
        else if (stage === "needs-info") needsInfoAnswers.push(formatAnswerText(q, action));
        else if (stage === "needs-human") needsHumanAnswers.push(formatAnswerText(q, action));
      } else if (atype === "defer" && q) {
        q.status = "deferred";
      } else if (atype === "reopen" && q) {
        q.status = "reopened";
        q.answer = null;
        if (state.visual) state.visual.stale = true;
      } else if (atype === "explore" && q) {
        const report = await runRoleFn("explore", "explore.md", { mode: "explore", q: action.q });
        const parsed = extractExploreBlock(report);
        if (parsed) q.explore = { at: utcNowIso(), rows: parsed.rows };
      } else if (atype === "thread" && q) {
        const text = String(action.text || "").trim();
        if (text) {
          q.thread = q.thread || [];
          q.thread.push({ who: "user", text, at });
          const report = await runRoleFn("explore", "explore.md", { mode: "thread", q: action.q, text });
          const parsed = extractExploreBlock(report);
          if (parsed?.reply) q.thread.push({ who: "agent", text: parsed.reply, at: utcNowIso() });
        }
      } else if (atype === "visualize" || atype === "visual-feedback") {
        const noteText = String(action.text || "").trim();
        const visual = state.visual;
        if (visual?.drawing) {
          visual.queued = visual.queued || [];
          visual.queued.push(noteText || "regenerate");
          if (atype === "visual-feedback" && noteText) {
            visual.thread = visual.thread || [];
            visual.thread.push({ who: "user", text: noteText, at });
          }
        } else {
          requestedVisual = true;
          if (action.q) compareQuestion = String(action.q);
          if (!state.visual) state.visual = defaultVisualState();
          state.visual.stale = false;
          state.visual.drawing = { seq, since: utcNowIso() };
          if (noteText) {
            visualRequestNotes.push(noteText);
            state.visual.thread = state.visual.thread || [];
            state.visual.thread.push({ who: "user", text: noteText, at });
          }
        }
      } else if (atype === "finish") {
        jobCmdFn("finish-grill", job.id);
        stage = "spec";
        job.stage = stage;
      } else if (atype === "skip") {
        jobCmdFn("finish-grill", job.id, "--skip");
        stage = "spec";
        job.stage = stage;
      } else if (atype === "continue-phase") {
        jobCmdFn("continue-phase", job.id);
        stage = "build";
        job.stage = stage;
      } else if (atype === "ceremony") {
        const level = normalizeCeremonyLevel(action.level);
        if (level) {
          jobCmdFn("ceremony", job.id, level, "--dashboard");
          job.ceremony = { level, source: "dashboard", locked: true };
        }
      } else if (atype === "feedback") {
        const text = String(action.text || "").trim();
        if (text) {
          jobCmdFn("feedback", job.id, { stdin: text });
          stage = "build";
          job.stage = stage;
        }
      } else if (atype === "approve") {
        try {
          jobCmdFn("open-prs", job.id);
          stage = "pr-ready";
          job.stage = stage;
        } catch (err) {
          state.superseded = state.superseded || [];
          state.superseded.push({
            seq,
            at: utcNowIso(),
            stage,
            action: "approve",
            reason: err?.message || "open-prs failed",
          });
        }
      } else if (atype === "resume-gate") {
        jobCmdFn("advance", job.id, "gate");
        stage = "gate";
        job.stage = stage;
      } else if (atype === "hold") {
        const reason = typeof action.reason === "string" && action.reason.trim() ? action.reason.trim() : "manual";
        const msg = typeof action.text === "string" ? action.text.trim() : "";
        jobCmdFn("hold", job.id, "--reason", reason, { stdin: msg });
        stage = "on-hold";
        job.stage = stage;
      } else if (atype === "resume") {
        const prov = typeof action.provider === "string" ? action.provider.trim() : "";
        const model = typeof action.model === "string" ? action.model.trim() : "";
        const effort = typeof action.effort === "string" ? action.effort.trim() : "";
        const steering = typeof action.text === "string" ? action.text.trim() : "";
        const cmdArgs = ["resume", job.id];
        if (prov) cmdArgs.push("--provider", prov);
        if (model) cmdArgs.push("--model", model);
        if (effort) cmdArgs.push("--effort", effort);
        if (steering) cmdArgs.push({ stdin: steering });
        jobCmdFn(...cmdArgs);
        stage = job.hold?.resume_stage || "build";
        job.stage = stage;
        job.hold = null;
        if (prov) job.provider_override = prov === "auto" ? null : prov;
        if (model) job.model_override = model === "auto" ? null : model;
        if (effort) job.effort_override = effort === "auto" ? null : effort;
      } else if (atype === "switch-provider") {
        const prov = typeof action.provider === "string" ? action.provider.trim() : "auto";
        const model = typeof action.model === "string" ? action.model.trim() : "";
        const effort = typeof action.effort === "string" ? action.effort.trim() : "";
        const cmdArgs = ["provider", job.id, prov || "auto"];
        if (model) cmdArgs.push("--model", model);
        if (effort) cmdArgs.push("--effort", effort);
        jobCmdFn(...cmdArgs);
        job.provider_override = (!prov || prov === "auto") ? null : prov;
        if (model) job.model_override = model === "auto" ? null : model;
        if (effort) job.effort_override = effort === "auto" ? null : effort;
        if (stage === "on-hold") {
          const rArgs = ["resume", job.id, "--provider", prov || "auto"];
          if (model) rArgs.push("--model", model);
          if (effort) rArgs.push("--effort", effort);
          jobCmdFn(...rArgs);
          stage = job.hold?.resume_stage || "build";
          job.stage = stage;
          job.hold = null;
        }
      } else if (atype === "reject") {
        const raw = action.reason ?? action.text ?? "";
        const reason = typeof raw === "string" ? raw.trim() : "";
        jobCmdFn("reject", job.id, { stdin: reason });
        stage = "rejected";
        job.stage = stage;
      }
    }

    if (needsInfoAnswers.length && stage === "needs-info") {
      jobCmdFn("answer", job.id, { stdin: needsInfoAnswers.join("\n") });
      stage = "intake";
      job.stage = stage;
    }
    if (needsHumanAnswers.length && stage === "needs-human") {
      jobCmdFn("feedback", job.id, { stdin: needsHumanAnswers.join("\n") });
      stage = "build";
      job.stage = stage;
    }
    if (grillAnswered && stage === "grill") {
      saveGrillState(jobDir, state);
      const report = await runRoleFn("grill", "grill.md", { seq });
      const payload = extractDecisionsBlock(report);
      if (payload) mergeDecisionsIntoGrill(state, payload);
    }

    saveGrillState(jobDir, state);
    if (requestedVisual) pendingVisualDraws.push([seq, visualRequestNotes, compareQuestion]);
    handled = seq;
  }

  state = loadGrillState(jobDir);
  state.agent = { status: "waiting", since: utcNowIso(), handled };
  saveGrillState(jobDir, state);
  job.events_handled = handled;

  for (const [seq, notes, cmpQ] of pendingVisualDraws) {
    if (asyncVisual) {
      const p = runVisualDraw(jobDir, seq, notes, runRoleFn, cmpQ);
      if (visualPromises) visualPromises.push(p);
    } else {
      await runVisualDraw(jobDir, seq, notes, runRoleFn, cmpQ);
    }
  }

  return job;
}
