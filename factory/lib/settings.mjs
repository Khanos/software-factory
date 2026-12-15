import fs from "node:fs";
import path from "node:path";

import { atomicWriteText } from "./paths.mjs";

const EFFORT_LEVELS = new Set(["low", "medium", "high"]);

export class SettingsValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = "SettingsValidationError";
  }
}

export const STAGE_GROUPS = [
  {
    group: "Intake & Deliberation",
    stages: [
      { role: "intake", label: "Intake", description: "Issue triage, scope, risk/complexity rating, and ceremony selection" },
      { role: "grill", label: "Grill", description: "Pre-spec design interview questions and decision cards" },
      { role: "explore", label: "Explore / Ask", description: "Option comparisons, discussion threads, and branch Q&A" },
      { role: "visualizer", label: "Visualizer", description: "Interactive HTML prototypes and diagrams" },
    ],
  },
  {
    group: "Spec & Build",
    stages: [
      { role: "spec-writer", label: "Spec Writer", description: "Technical specification and phased implementation plan" },
      { role: "builder", label: "Builder", description: "Code edits, tests, and fix rounds in the job worktree" },
    ],
  },
  {
    group: "Review & Approval",
    stages: [
      { role: "reviewer-code", label: "Code Reviewer", description: "Correctness, maintainability, and test coverage review" },
      { role: "reviewer-ux", label: "UX Reviewer", description: "Flows, edge cases, and usability review" },
      { role: "reviewer-ui", label: "UI Reviewer", description: "Visual polish, layout, and accessibility review" },
      { role: "reviewer-security", label: "Security Reviewer", description: "Auth, permissions, injection, and secrets review" },
      { role: "approver", label: "Approver", description: "Final merge-readiness gate before opening PRs" },
    ],
  },
  {
    group: "Wrap-up",
    stages: [
      { role: "retro", label: "Retro", description: "ADRs and lessons learned after multi-round builds" },
    ],
  },
];

export function settingsPathForJobsDir(jobsDir) {
  return path.join(jobsDir, "settings.json");
}

function cleanPrefValue(val) {
  if (val === null || val === undefined) return null;
  const s = String(val).trim();
  if (!s || s === "auto") return null;
  return s;
}

export function normalizeStagePref(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { provider: null, model: null, effort: null };
  }
  const provider = cleanPrefValue(raw.provider);
  const model = provider ? cleanPrefValue(raw.model) : null;
  const effort = cleanPrefValue(raw.effort);
  return { provider, model, effort };
}

export function loadSettings(jobsDir) {
  const empty = { version: 1, stages: {} };
  if (!jobsDir) return empty;
  const filePath = settingsPathForJobsDir(jobsDir);
  if (!fs.existsSync(filePath)) return empty;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf-8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return empty;
    const rawStages = parsed.stages && typeof parsed.stages === "object" && !Array.isArray(parsed.stages)
      ? parsed.stages
      : {};
    const stages = {};
    for (const [role, pref] of Object.entries(rawStages)) {
      const norm = normalizeStagePref(pref);
      if (norm.provider || norm.model || norm.effort) {
        stages[role] = norm;
      }
    }
    return { version: 1, stages };
  } catch {
    return empty;
  }
}

export function validateAndNormalizeSettings(payload, config) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new SettingsValidationError("settings payload must be a JSON object");
  }
  const rawStages = payload.stages === undefined ? {} : payload.stages;
  if (!rawStages || typeof rawStages !== "object" || Array.isArray(rawStages)) {
    throw new SettingsValidationError("settings.stages must be an object");
  }

  const stageRouting = config?.stage_routing || {};
  const providersCfg = config?.providers || {};
  const stages = {};

  for (const [role, rawPref] of Object.entries(rawStages)) {
    if (!(role in stageRouting)) {
      throw new SettingsValidationError(`unknown stage role: ${JSON.stringify(role)}`);
    }
    if (!rawPref || typeof rawPref !== "object" || Array.isArray(rawPref)) {
      throw new SettingsValidationError(`stage ${JSON.stringify(role)} setting must be an object`);
    }
    const provider = cleanPrefValue(rawPref.provider);
    const model = cleanPrefValue(rawPref.model);
    const effort = cleanPrefValue(rawPref.effort);

    if (provider && !(provider in providersCfg)) {
      throw new SettingsValidationError(`unknown provider ${JSON.stringify(provider)} for stage ${JSON.stringify(role)}`);
    }
    if (model && !provider) {
      throw new SettingsValidationError(`stage ${JSON.stringify(role)} cannot set model ${JSON.stringify(model)} without a provider`);
    }
    if (effort && !EFFORT_LEVELS.has(effort)) {
      throw new SettingsValidationError(`invalid effort ${JSON.stringify(effort)} for stage ${JSON.stringify(role)} (expected low, medium, or high)`);
    }
    if (provider || model || effort) {
      stages[role] = { provider, model, effort };
    }
  }

  return { version: 1, stages };
}

export function saveSettings(jobsDir, payload, config) {
  const normalized = validateAndNormalizeSettings(payload, config);
  atomicWriteText(settingsPathForJobsDir(jobsDir), JSON.stringify(normalized, null, 2) + "\n");
  return normalized;
}

export function resolveStagePreferences(role, { job = null, settings = null } = {}) {
  const stagePref = settings?.stages?.[role] || {};
  const jobProvider = cleanPrefValue(job?.provider_override);
  const jobModel = cleanPrefValue(job?.model_override);
  const jobEffort = cleanPrefValue(job?.effort_override);

  let preferredProvider;
  let preferredModel;
  if (jobProvider) {
    preferredProvider = jobProvider;
    preferredModel = jobModel || (stagePref.provider === jobProvider ? cleanPrefValue(stagePref.model) : null);
  } else {
    preferredProvider = cleanPrefValue(stagePref.provider);
    preferredModel = jobModel || cleanPrefValue(stagePref.model);
  }
  const preferredEffort = jobEffort || cleanPrefValue(stagePref.effort);

  return { preferredProvider, preferredModel, preferredEffort };
}

export function describeStageDefault(rule) {
  if (!rule || typeof rule !== "object") return "default";
  if ("tier" in rule) return `${rule.tier} / ${rule.effort}`;
  const parts = [];
  if (rule.low) parts.push(`low: ${rule.low.tier}/${rule.low.effort}`);
  if (rule.medium) parts.push(`med: ${rule.medium.tier}/${rule.medium.effort}`);
  if (rule.high) parts.push(`high: ${rule.high.tier}/${rule.high.effort}`);
  return parts.join(" · ") || "default";
}
