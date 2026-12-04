import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, normalize } from "node:path";
import process from "node:process";

export type JsonObject = Record<string, unknown>;

export interface QuotaEntry {
  remaining_fraction: number;
  reset_in_seconds: number | null;
  reset_time: string | null;
}

export type QuotaMap = Record<string, QuotaEntry>;

const SAFE_ID_RE = /[^A-Za-z0-9_.-]+/g;
const GEMINI_MODEL_TOKENS = ["gemini", "neon", "argon", "orchestrator"];
const THIRD_PARTY_MODEL_TOKENS = [
  "claude",
  "sonnet",
  "opus",
  "haiku",
  "gpt",
  "openai",
  "o1",
  "o3",
  "o4",
];

export function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  return null;
}

function expandHome(rawPath: string): string {
  if (rawPath === "~") {
    return homedir();
  }
  if (rawPath.startsWith("~/")) {
    return join(homedir(), rawPath.slice(2));
  }
  return rawPath;
}

export function stateDir(): string {
  const override = (process.env.AGY_TURN_STATS_STATE_DIR ?? "").trim();
  if (override) {
    return expandHome(override);
  }
  const xdgCache = (process.env.XDG_CACHE_HOME ?? "").trim();
  const base = xdgCache ? expandHome(xdgCache) : join(homedir(), ".cache");
  return join(base, "agy-turn-stats");
}

export function sanitizeId(value: string): string {
  const cleaned = value
    .trim()
    .replace(SAFE_ID_RE, "_")
    .replace(/^[._]+|[._]+$/g, "");
  if (!cleaned) {
    return "default";
  }
  return cleaned.slice(0, 96);
}

export function atomicWriteJson(filePath: string, data: JsonObject): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(dir, `.tmp_${process.pid}_${randomBytes(6).toString("hex")}.json`);
  try {
    writeFileSync(tmpPath, JSON.stringify(data), "utf8");
    renameSync(tmpPath, filePath);
  } catch (error) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failure.
    }
    throw error;
  }
}

export function readJson(filePath: string): JsonObject | null {
  try {
    const raw = readFileSync(filePath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function readStdinBytes(): Buffer {
  try {
    return readFileSync(0);
  } catch {
    return Buffer.alloc(0);
  }
}

export function formatTokens(n: number): string {
  const count = Math.max(0, Math.trunc(n));
  if (count < 1_000) {
    return String(count);
  }
  if (count < 1_000_000) {
    let text = (count / 1_000).toFixed(1);
    if (text.endsWith(".0")) {
      text = text.slice(0, -2);
    }
    return `${text}k`;
  }
  const text = (count / 1_000_000).toFixed(2).replace(/0+$/, "").replace(/\.$/, "");
  return `${text}M`;
}

export function formatDuration(seconds: number): string {
  const secs = Math.max(0, seconds);
  if (secs < 1) {
    return `${Math.round(secs * 1000)}ms`;
  }
  if (secs < 60) {
    return `${secs.toFixed(1)}s`;
  }
  const totalSecs = Math.round(secs);
  if (totalSecs < 3600) {
    const mins = Math.floor(totalSecs / 60);
    const rem = totalSecs % 60;
    return `${mins}m ${rem}s`;
  }
  const hours = Math.floor(totalSecs / 3600);
  const mins = Math.floor((totalSecs % 3600) / 60);
  return `${hours}h ${String(mins).padStart(2, "0")}m`;
}

export function formatResetCountdown(seconds: unknown): string | null {
  const num = asNumber(seconds);
  if (num === null || num <= 0) {
    return null;
  }
  if (num < 60) {
    return "<1m";
  }
  const mins = Math.round(num / 60);
  if (mins < 60) {
    return `${mins}m`;
  }
  const hours = Math.round(num / 3600);
  if (hours < 24) {
    return `${hours}h`;
  }
  return `${Math.round(num / 86400)}d`;
}

export function extractQuotaMap(payload: JsonObject): QuotaMap {
  const raw = payload.quota;
  if (!isRecord(raw)) {
    return {};
  }

  const result: QuotaMap = {};
  for (const [bucket, entry] of Object.entries(raw)) {
    if (!isRecord(entry)) {
      continue;
    }
    const rem = asNumber(
      "remaining_fraction" in entry ? entry.remaining_fraction : entry.remainingFraction,
    );
    if (rem === null) {
      continue;
    }
    const resetSecs = asNumber(
      "reset_in_seconds" in entry ? entry.reset_in_seconds : entry.resetInSeconds,
    );
    const resetTimeRaw = entry.reset_time ?? entry.resetTime;
    result[bucket] = {
      remaining_fraction: rem,
      reset_in_seconds: resetSecs,
      reset_time: typeof resetTimeRaw === "string" ? resetTimeRaw : null,
    };
  }
  return result;
}

export function sortQuotaBuckets(names: Iterable<string>): string[] {
  const rank = (name: string): number => {
    const lower = name.toLowerCase();
    if (lower.includes("5h") || lower.includes("hour")) {
      return 0;
    }
    if (lower.includes("day") || lower.includes("24h")) {
      return 1;
    }
    if (lower.includes("week")) {
      return 2;
    }
    return 3;
  };

  return [...names].sort((a, b) => {
    const diff = rank(a) - rank(b);
    if (diff !== 0) {
      return diff;
    }
    return a.toLowerCase().localeCompare(b.toLowerCase());
  });
}

export function selectQuotaBuckets(quota: QuotaMap, models: Iterable<string>): string[] {
  const names = sortQuotaBuckets(Object.keys(quota));
  if (names.length === 0) {
    return [];
  }

  const families = new Set<string>();
  for (const model of models) {
    const lower = model.toLowerCase();
    if (THIRD_PARTY_MODEL_TOKENS.some((tok) => lower.includes(tok))) {
      families.add("3p");
    } else if (GEMINI_MODEL_TOKENS.some((tok) => lower.includes(tok))) {
      families.add("gemini");
    }
  }

  if (families.size === 0) {
    return names;
  }

  const matched = names.filter((bucket) => {
    const lower = bucket.toLowerCase();
    if (families.has("gemini") && lower.includes("gemini")) {
      return true;
    }
    if (
      families.has("3p") &&
      (lower.includes("3p") || lower.includes("claude") || lower.includes("gpt"))
    ) {
      return true;
    }
    return false;
  });

  return matched.length > 0 ? matched : names;
}

export function extractConversationId(payload: JsonObject): string | null {
  for (const key of ["conversationId", "conversation_id", "sessionId", "session_id"]) {
    const val = payload[key];
    if (typeof val === "string" && val.trim()) {
      return val.trim();
    }
  }
  return null;
}

function normPath(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) {
    return null;
  }
  return normalize(expandHome(value.trim()));
}

export function extractWorkspaceDirs(payload: JsonObject): Set<string> {
  const dirs = new Set<string>();
  const cwd = normPath(payload.cwd);
  if (cwd) {
    dirs.add(cwd);
  }

  const wsPaths = payload.workspacePaths ?? payload.workspace_paths;
  if (Array.isArray(wsPaths)) {
    for (const item of wsPaths) {
      const norm = normPath(item);
      if (norm) {
        dirs.add(norm);
      }
    }
  }

  const workspace = payload.workspace;
  if (isRecord(workspace)) {
    for (const key of ["current_dir", "currentDir", "project_dir", "projectDir", "cwd"]) {
      const norm = normPath(workspace[key]);
      if (norm) {
        dirs.add(norm);
      }
    }
  } else if (typeof workspace === "string") {
    const norm = normPath(workspace);
    if (norm) {
      dirs.add(norm);
    }
  }

  return dirs;
}

export function extractContextPct(payload: JsonObject): number | null {
  const cw = payload.context_window ?? payload.contextWindow;
  if (!isRecord(cw)) {
    return null;
  }

  const used = asNumber("used_percentage" in cw ? cw.used_percentage : cw.usedPercentage);
  if (used !== null) {
    return Math.max(0, Math.min(100, used));
  }

  const remaining = asNumber(
    "remaining_percentage" in cw ? cw.remaining_percentage : cw.remainingPercentage,
  );
  if (remaining !== null) {
    return Math.max(0, Math.min(100, 100 - remaining));
  }

  return null;
}

export function extractSessionTokens(payload: JsonObject): [number, number] | null {
  const cw = payload.context_window ?? payload.contextWindow;
  if (!isRecord(cw)) {
    return null;
  }

  const totIn = asNumber("total_input_tokens" in cw ? cw.total_input_tokens : cw.totalInputTokens);
  const totOut = asNumber(
    "total_output_tokens" in cw ? cw.total_output_tokens : cw.totalOutputTokens,
  );
  if (totIn === null || totOut === null) {
    return null;
  }
  return [Math.max(0, Math.trunc(totIn)), Math.max(0, Math.trunc(totOut))];
}

export function extractCostUsd(payload: JsonObject): number | null {
  const cost = payload.cost;
  if (!isRecord(cost)) {
    return null;
  }
  for (const key of ["total_usd", "total_cost_usd", "totalUsd", "totalCostUsd"]) {
    const val = asNumber(cost[key]);
    if (val !== null) {
      return val;
    }
  }
  return null;
}
