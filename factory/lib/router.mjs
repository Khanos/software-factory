export const TIER_ORDER = ["fast", "standard", "frontier"];
export const EFFORT_ORDER = ["low", "medium", "high"];
export const COMPLEXITY_ROLES = new Set(["spec-writer", "builder"]);

export class RoutingError extends Error {
  constructor(message) {
    super(message);
    this.name = "RoutingError";
  }
}

function stepUp(tier, effort, steps = 1) {
  let tIdx = TIER_ORDER.indexOf(tier);
  let eIdx = EFFORT_ORDER.indexOf(effort);
  for (let i = 0; i < steps; i++) {
    if (eIdx < EFFORT_ORDER.length - 1) eIdx += 1;
    else if (tIdx < TIER_ORDER.length - 1) tIdx += 1;
  }
  return [TIER_ORDER[tIdx], EFFORT_ORDER[eIdx]];
}

function stepDown(tier, effort, steps = 1) {
  let tIdx = TIER_ORDER.indexOf(tier);
  let eIdx = EFFORT_ORDER.indexOf(effort);
  for (let i = 0; i < steps; i++) {
    if (eIdx > 0) eIdx -= 1;
    else if (tIdx > 0) tIdx -= 1;
  }
  return [TIER_ORDER[tIdx], EFFORT_ORDER[eIdx]];
}

function fallbackTierOrder(tier) {
  if (tier === "fast") return ["fast", "standard", "frontier"];
  if (tier === "standard") return ["standard", "frontier", "fast"];
  return ["frontier", "standard", "fast"];
}

function isAvailable(availability, provider, model, unhealthy) {
  if (unhealthy.has(`${provider}::${model}`)) return false;
  const pinfo = availability?.providers?.[provider];
  if (!pinfo || !pinfo.available) return false;
  return Array.isArray(pinfo.models) && pinfo.models.includes(model);
}

export function resolveStage(
  config,
  availability,
  role,
  {
    complexity = null,
    risk = null,
    roundNum = 1,
    profile = "balanced",
    unhealthy = null,
    minTier = null,
    preferredProvider = null,
    preferredModel = null,
    preferredEffort = null,
  } = {},
) {
  if (!["balanced", "fast", "quality"].includes(profile)) {
    throw new RoutingError(`unknown routing profile ${JSON.stringify(profile)}`);
  }
  const stageRouting = config?.stage_routing || {};
  if (!(role in stageRouting)) {
    throw new RoutingError(`role ${JSON.stringify(role)} is missing from config.json stage_routing`);
  }

  const entry = stageRouting[role];
  let signalName;
  let signalValue;
  let rule;
  if ("tier" in entry) {
    signalName = "fixed";
    signalValue = "default";
    rule = entry;
  } else {
    if (COMPLEXITY_ROLES.has(role)) {
      signalName = complexity ? "complexity" : "risk_fallback";
      signalValue = complexity || risk || "medium";
    } else {
      signalName = "risk";
      signalValue = risk || "medium";
    }
    rule = entry[signalValue] || entry.medium;
    if (!rule) throw new RoutingError(`no routing rule for ${role} at level ${signalValue}`);
  }

  let { tier, effort } = rule;
  if (!TIER_ORDER.includes(tier)) throw new RoutingError(`unknown capability tier ${tier}`);
  if (!EFFORT_ORDER.includes(effort)) throw new RoutingError(`unknown effort level ${effort}`);

  if (profile === "fast") [tier, effort] = stepDown(tier, effort, 1);
  else if (profile === "quality") [tier, effort] = stepUp(tier, effort, 1);

  let escalated = false;
  if (role === "builder" && roundNum > 1) {
    const [newTier, newEffort] = stepUp(tier, effort, Math.min(2, roundNum - 1));
    escalated = newTier !== tier || newEffort !== effort;
    tier = newTier;
    effort = newEffort;
  }
  if (minTier && TIER_ORDER.includes(minTier) && TIER_ORDER.indexOf(tier) < TIER_ORDER.indexOf(minTier)) {
    tier = minTier;
  }
  if (preferredEffort && EFFORT_ORDER.includes(preferredEffort)) {
    effort = preferredEffort;
  }

  const unhealthySet = unhealthy || new Set();
  const tiersCfg = config?.tiers || {};
  const seen = new Set();
  const candidates = [];

  if (preferredProvider && preferredModel) {
    const key = `${preferredProvider}::${preferredModel}`;
    if (!seen.has(key) && isAvailable(availability, preferredProvider, preferredModel, unhealthySet)) {
      seen.add(key);
      const suffixMatch = String(preferredModel).match(/-(low|medium|high)$/);
      const candidateEffort = preferredEffort || (suffixMatch ? suffixMatch[1] : effort);
      candidates.push({ provider: preferredProvider, model: preferredModel, effort: candidateEffort, tier });
    }
  }

  if (preferredProvider) {
    for (const candidateTier of fallbackTierOrder(tier)) {
      for (const item of tiersCfg[candidateTier] || []) {
        if (item.provider !== preferredProvider) continue;
        const key = `${item.provider}::${item.model}`;
        if (!seen.has(key) && isAvailable(availability, item.provider, item.model, unhealthySet)) {
          seen.add(key);
          candidates.push({ provider: item.provider, model: item.model, effort, tier: candidateTier });
        }
      }
    }
    const pinfo = availability?.providers?.[preferredProvider];
    if (pinfo?.available && Array.isArray(pinfo.models)) {
      for (const model of pinfo.models) {
        const key = `${preferredProvider}::${model}`;
        if (!seen.has(key) && isAvailable(availability, preferredProvider, model, unhealthySet)) {
          seen.add(key);
          candidates.push({ provider: preferredProvider, model, effort, tier });
        }
      }
    }
  }

  for (const ov of rule.override || []) {
    const key = `${ov.provider}::${ov.model}`;
    if (!seen.has(key) && isAvailable(availability, ov.provider, ov.model, unhealthySet)) {
      seen.add(key);
      candidates.push({ provider: ov.provider, model: ov.model, effort: ov.effort || effort, tier });
    }
  }

  for (const candidateTier of fallbackTierOrder(tier)) {
    for (const item of tiersCfg[candidateTier] || []) {
      const key = `${item.provider}::${item.model}`;
      if (!seen.has(key) && isAvailable(availability, item.provider, item.model, unhealthySet)) {
        seen.add(key);
        candidates.push({ provider: item.provider, model: item.model, effort, tier: candidateTier });
      }
    }
  }

  if (!candidates.length) {
    throw new RoutingError(
      `no available execution target for ${role} (tier=${tier}, effort=${effort}, profile=${profile})`,
    );
  }

  return {
    role,
    signal_name: signalName,
    signal_value: signalValue,
    profile,
    round_num: roundNum,
    tier,
    effort,
    escalated,
    candidates,
    selected: candidates[0],
  };
}
