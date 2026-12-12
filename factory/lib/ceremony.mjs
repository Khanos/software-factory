export const CEREMONY_LEVELS = ["small_tweak", "small_feature", "big_or_fuzzy", "high_stakes"];

const ALIASES = {
  tweak: "small_tweak",
  small_tweak: "small_tweak",
  "small-tweak": "small_tweak",
  feature: "small_feature",
  small_feature: "small_feature",
  "small-feature": "small_feature",
  big: "big_or_fuzzy",
  fuzzy: "big_or_fuzzy",
  big_or_fuzzy: "big_or_fuzzy",
  "big-or-fuzzy": "big_or_fuzzy",
  high: "high_stakes",
  security: "high_stakes",
  high_stakes: "high_stakes",
  "high-stakes": "high_stakes",
};

export const DEFAULT_CEREMONIES = {
  small_tweak: {
    label: "Small Tweak",
    tagline: "Just Do It · Check It Yourself",
    grill: false,
    skip_spec: true,
    skip_review: true,
    tdd: false,
    phases: false,
    doubt_driven: false,
    force_security_reviewer: false,
    force_frontier_approver: false,
  },
  small_feature: {
    label: "Small Feature",
    tagline: "Grill · TDD",
    grill: true,
    skip_spec: true,
    skip_review: false,
    tdd: true,
    phases: false,
    doubt_driven: false,
    force_security_reviewer: false,
    force_frontier_approver: false,
  },
  big_or_fuzzy: {
    label: "Big or Fuzzy",
    tagline: "Spec + Plan · Phases, Verified In Between",
    grill: true,
    skip_spec: false,
    skip_review: false,
    tdd: false,
    phases: true,
    pause_between_phases: true,
    doubt_driven: false,
    force_security_reviewer: false,
    force_frontier_approver: false,
  },
  high_stakes: {
    label: "High Stakes",
    tagline: "Full Review · Doubt-Driven · Security Hardening",
    grill: true,
    skip_spec: false,
    skip_review: false,
    tdd: false,
    phases: false,
    doubt_driven: true,
    force_security_reviewer: true,
    force_frontier_approver: true,
  },
};

export function normalizeCeremonyLevel(raw) {
  if (typeof raw !== "string") return null;
  const key = raw.trim().toLowerCase();
  return ALIASES[key] || null;
}

export function deriveCeremonyLevel(intake, { targetRepos = [], proposed = null } = {}) {
  const risk = String(intake?.risk || "low").toLowerCase();
  const complexity = String(intake?.complexity || risk).toLowerCase();
  const surfaces = Array.isArray(intake?.surfaces) ? intake.surfaces.map((s) => String(s).toLowerCase()) : [];
  const rescoped = Boolean(intake?.rescoped);

  // Guardrail: security surface or high risk always defaults to high_stakes
  if (risk === "high" || surfaces.includes("security")) {
    return "high_stakes";
  }

  const proposedNorm = normalizeCeremonyLevel(proposed ?? intake?.ceremony);
  if (proposedNorm) return proposedNorm;

  if (complexity === "high") return "big_or_fuzzy";
  if (complexity === "medium" && risk === "medium") {
    return rescoped || targetRepos.length > 1 ? "big_or_fuzzy" : "small_feature";
  }
  if (complexity === "low" && risk === "low") {
    return "small_tweak";
  }
  return "small_feature";
}

export function getCeremonyPolicy(config, job) {
  const level = normalizeCeremonyLevel(job?.ceremony?.level);
  if (!level) {
    return {
      level: null,
      legacy: true,
      grill: null,
      skip_spec: false,
      skip_review: false,
      tdd: false,
      phases: false,
      pause_between_phases: false,
      doubt_driven: false,
      force_security_reviewer: false,
      force_frontier_approver: false,
    };
  }
  const base = DEFAULT_CEREMONIES[level];
  const cfgOverride = config?.ceremonies?.[level] || {};
  return { level, legacy: false, ...base, ...cfgOverride };
}

export function ceremonyPromptBlock(level, role, { activePhase = null } = {}) {
  const norm = normalizeCeremonyLevel(level);
  if (!norm) return "";
  const lines = [`## Ceremony mode: \`${norm}\``];
  if (role === "builder") {
    if (norm === "small_tweak") {
      lines.push(
        "- **Direct mode (`small_tweak`):** No `spec.md` is required. Read `task.md` and `intake.md`, make the smallest surgical edit that satisfies the request, run `checks.sh`, and keep the diff minimal.",
      );
    } else if (norm === "small_feature") {
      lines.push(
        "- **Strict TDD mode (`small_feature`):** Follow red-green-refactor explicitly:",
        "  1. Write or update failing unit/integration tests covering the expected behavior first and run them to confirm **RED**.",
        "  2. Implement the minimal production code to turn the tests **GREEN**.",
        "  3. Refactor if needed and run `checks.sh`. Record the RED → GREEN test evidence under `## Validation`.",
      );
    } else if (norm === "big_or_fuzzy") {
      lines.push(
        activePhase
          ? `- **Phased mode (\`big_or_fuzzy\`):** Active phase: **Phase ${activePhase.id} — ${activePhase.title}**. Implement ONLY this phase from \`plan.md\`. Do not touch later phases; leave the branch green on \`checks.sh\`.`
          : "- **Phased mode (`big_or_fuzzy`):** Follow `spec.md` and `plan.md` strictly phase by phase and leave the branch green on `checks.sh`.",
      );
    } else if (norm === "high_stakes") {
      lines.push(
        "- **Hardening mode (`high_stakes`):** Validate all inputs, auth/permission boundaries, and error paths explicitly. Avoid irreversible migrations without rollback steps, and add negative/security regression tests.",
      );
    }
  } else if (role === "spec-writer" && norm === "big_or_fuzzy") {
    lines.push(
      "- **Phased plan (`big_or_fuzzy`):** Divide `plan.md` into sequential verifiable phases using exact headings `## Phase 1: <title>`, `## Phase 2: <title>`, ... (include the repo name in the title when multi-repo). Each phase must leave `checks.sh` passing.",
    );
  } else if (role === "grill") {
    if (norm === "small_feature") {
      lines.push("- Keep Grill short and focused: ask only the 1–3 key decisions needed to unblock TDD implementation.");
    } else if (norm === "high_stakes") {
      lines.push("- Deep Grill: surface failure modes, irreversible migrations, rollback strategy, and security boundaries.");
    }
  } else if (role.startsWith("reviewer-") && norm === "small_feature") {
    lines.push("- Verify the diff includes real unit/integration tests (TDD coverage) matching the settled behavior.");
  } else if (role.startsWith("reviewer-") && norm === "high_stakes") {
    lines.push(
      "- **Doubt-Driven & Security Hardening (`high_stakes`):** Explicitly challenge implicit assumptions, race conditions, silent error swallowing, backward compatibility, and attack surface before returning `VERDICT: PASS`.",
    );
  } else if (role === "approver" && norm === "high_stakes") {
    lines.push(
      "- **Doubt-Driven & Rollback check (`high_stakes`):** Include a `## Doubt-driven & Rollback check` section in `decision.md` covering: (1) production failure impact, (2) concrete rollback steps, (3) confirmation of `reviewer-security: PASS`, and (4) absence of destructive irreversible migrations.",
    );
  } else {
    return "";
  }
  return `\n\n${lines.join("\n")}\n`;
}
