import fs from "node:fs";
import path from "node:path";

import { utcNowIso } from "./logging.mjs";

export const ACTIVITY_FILE = "activity.jsonl";
export const MAX_ACTIVITY_BYTES = 2 * 1024 * 1024; // 2 MB rotation threshold
export const KEEP_ACTIVITY_BYTES = 1 * 1024 * 1024; // keep last 1 MB after rotation
export const MAX_LINE_CHARS = 2000;

function isPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function activityPath(jobDir) {
  return path.join(jobDir, ACTIVITY_FILE);
}

export function makeRunId(role) {
  return `${role}-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

export function maybeRotateActivity(filePath, { maxBytes = MAX_ACTIVITY_BYTES, keepBytes = KEEP_ACTIVITY_BYTES } = {}) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return false;
  }
  if (stat.size <= maxBytes) return false;
  const start = Math.max(0, stat.size - keepBytes);
  const fd = fs.openSync(filePath, "r");
  let tailBuf;
  try {
    tailBuf = Buffer.alloc(stat.size - start);
    fs.readSync(fd, tailBuf, 0, tailBuf.length, start);
  } finally {
    fs.closeSync(fd);
  }
  const text = tailBuf.toString("utf-8");
  const firstNl = start > 0 ? text.indexOf("\n") : -1;
  const trimmed = firstNl !== -1 ? text.slice(firstNl + 1) : text;
  const tmp = `${filePath}.rot.${process.pid}`;
  fs.writeFileSync(tmp, trimmed, "utf-8");
  fs.renameSync(tmp, filePath);
  return true;
}

export function appendActivity(jobDir, event) {
  if (!jobDir) return;
  try {
    fs.mkdirSync(jobDir, { recursive: true });
    const filePath = activityPath(jobDir);
    const record = { ts: utcNowIso(), ...event };
    if (typeof record.text === "string" && record.text.length > MAX_LINE_CHARS) {
      record.text = record.text.slice(0, MAX_LINE_CHARS) + "…";
    }
    fs.appendFileSync(filePath, JSON.stringify(record) + "\n", "utf-8");
    if (record.type === "end") {
      maybeRotateActivity(filePath);
    }
  } catch {}
}

function parseJsonlSlice(text, dropFirstPartial = false) {
  let raw = text;
  if (dropFirstPartial) {
    const idx = raw.indexOf("\n");
    if (idx === -1) return [];
    raw = raw.slice(idx + 1);
  }
  const entries = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === "object") entries.push(obj);
    } catch {}
  }
  return entries;
}

export function computeActiveRuns(entries) {
  const open = new Map();
  for (const ev of entries) {
    if (!ev || !ev.run) continue;
    if (ev.type === "start") {
      open.set(ev.run, { run: ev.run, role: ev.role || "agent", provider: ev.provider || "", pid: ev.pid || null, ts: ev.ts || "" });
    } else if (ev.type === "end") {
      open.delete(ev.run);
    }
  }
  const live = [];
  for (const info of open.values()) {
    if (info.pid && !isPidAlive(info.pid)) continue;
    live.push(info);
  }
  return live;
}

export function readActivityChunk(jobDir, { offset = null, tailBytes = 65536 } = {}) {
  const filePath = activityPath(jobDir);
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return { offset: 0, size: 0, reset: false, active_runs: [], entries: [] };
  }
  const size = stat.size;
  let reset = false;
  let readStart = 0;
  let dropFirstPartial = false;

  if (offset === null || offset === undefined || Number.isNaN(Number(offset))) {
    readStart = Math.max(0, size - Math.max(1024, Number(tailBytes) || 65536));
    dropFirstPartial = readStart > 0;
  } else {
    const numOffset = Math.max(0, Math.floor(Number(offset)));
    if (numOffset > size) {
      reset = true;
      readStart = Math.max(0, size - Math.max(1024, Number(tailBytes) || 65536));
      dropFirstPartial = readStart > 0;
    } else {
      readStart = numOffset;
    }
  }

  let entries = [];
  if (size > readStart) {
    const fd = fs.openSync(filePath, "r");
    try {
      const buf = Buffer.alloc(size - readStart);
      fs.readSync(fd, buf, 0, buf.length, readStart);
      entries = parseJsonlSlice(buf.toString("utf-8"), dropFirstPartial);
    } finally {
      fs.closeSync(fd);
    }
  }

  // Compute active_runs from the recent tail (up to 64 KB) so incremental polls still know live status
  let activeEntries = entries;
  if (readStart > 0 && size > 0) {
    const tailStart = Math.max(0, size - 65536);
    const fd = fs.openSync(filePath, "r");
    try {
      const buf = Buffer.alloc(size - tailStart);
      fs.readSync(fd, buf, 0, buf.length, tailStart);
      activeEntries = parseJsonlSlice(buf.toString("utf-8"), tailStart > 0);
    } finally {
      fs.closeSync(fd);
    }
  }

  return {
    offset: size,
    size,
    reset,
    active_runs: computeActiveRuns(activeEntries),
    entries,
  };
}
