import fs from "node:fs";
import path from "node:path";

export function utcNowIso() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function estimateCostUsd(config, model, usage) {
  if (!usage) return null;
  const prices = {
    ...(config?.prices_usd_per_mtok || {}),
    ...(config?.codex?.prices_usd_per_mtok || {}),
  };
  const price = prices[model];
  if (!price) return null;
  const inp = Number(usage.input_tokens || 0);
  const out = Number(usage.output_tokens || 0);
  const cacheRead = Number(usage.cache_read_tokens || 0);
  const cacheWrite = Number(usage.cache_write_tokens || 0);
  const writeRate = Number(price.cache_write ?? price.cache_write_5m ?? price.input ?? 0);
  const readRate = Number(price.cache_read ?? price.input ?? 0);
  const total = (inp * Number(price.input) + out * Number(price.output) + cacheRead * readRate + cacheWrite * writeRate) / 1e6;
  return Number(total.toFixed(6));
}

export function appendRoutingEvent(jobDir, event) {
  const record = { at: utcNowIso(), ...event };
  if (typeof record.error_detail === "string" && record.error_detail.length > 1000) {
    record.error_detail = record.error_detail.slice(0, 1000) + "… (truncated)";
  }
  const filePath = path.join(jobDir, "routing.jsonl");
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, JSON.stringify(record) + "\n", "utf-8");
}

export function readRoutingEvents(jobDir) {
  const filePath = path.join(jobDir, "routing.jsonl");
  if (!fs.existsSync(filePath)) return [];
  const out = [];
  for (const raw of fs.readFileSync(filePath, "utf-8").split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    try {
      const obj = JSON.parse(line);
      if (obj && typeof obj === "object") out.push(obj);
    } catch {}
  }
  return out;
}

export function summarizeRouting(events) {
  const byRole = {};
  let fallbacks = 0;
  for (const ev of events) {
    const role = ev.role;
    if (!role) continue;
    if (ev.action === "fallback") fallbacks += 1;
    const prev = byRole[role] || { attempts: 0, fallbacks: 0 };
    byRole[role] = {
      provider: ev.provider ?? null,
      model: ev.model ?? null,
      effort: ev.effort ?? null,
      effort_applied: ev.effort_applied ?? null,
      tier: ev.tier ?? null,
      status: ev.status ?? null,
      error_class: ev.error_class ?? null,
      round: ev.round ?? null,
      attempts: prev.attempts + 1,
      fallbacks: prev.fallbacks + (ev.action === "fallback" ? 1 : 0),
    };
  }
  return {
    stages: byRole,
    total_attempts: events.length,
    total_fallbacks: fallbacks,
  };
}
