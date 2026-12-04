#!/usr/bin/env node
/**
 * Antigravity lifecycle hook handler for the turn-stats plugin.
 *
 * Handles PreInvocation (records turn start time and quota/cost baseline) and
 * PostInvocation (computes per-turn metrics and saves last_turn_status for the
 * companion statusline bridge, with optional inline step injection).
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import {
  asNumber,
  atomicWriteJson,
  extractContextPct,
  extractConversationId,
  extractCostUsd,
  extractQuotaMap,
  extractWorkspaceDirs,
  formatDuration,
  formatResetCountdown,
  formatTokens,
  isRecord,
  readJson,
  readStdinBytes,
  sanitizeId,
  selectQuotaBuckets,
  stateDir,
  type JsonObject,
  type QuotaMap,
} from "./stats_common.mts";

const DEFAULT_QUOTA_MAX_AGE_SECS = 900;
const FALLBACK_SESSION_MAX_AGE_SECS = 120;
const INCOMPLETE_STATUSES = new Set(["RUNNING", "PENDING", "IN_PROGRESS"]);

interface ModelStats {
  calls: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
}

function quotaMaxAge(): number {
  const raw = (process.env.AGY_TURN_STATS_QUOTA_MAX_AGE_SECS ?? "").trim();
  if (!raw) {
    return DEFAULT_QUOTA_MAX_AGE_SECS;
  }
  const val = Number(raw);
  return Number.isFinite(val) && val > 0 ? val : DEFAULT_QUOTA_MAX_AGE_SECS;
}

function inlineMode(): "off" | "user_markdown" | "system_message" {
  const mode = (process.env.AGY_TURN_STATS_INLINE_MODE ?? "off").trim().toLowerCase();
  if (mode === "user_markdown" || mode === "system_message") {
    return mode;
  }
  return "off";
}

function parseIso8601(value: unknown): number | null {
  if (typeof value !== "string" || !value.trim()) {
    return null;
  }
  const ms = Date.parse(value.trim());
  return Number.isFinite(ms) ? ms / 1000 : null;
}

function asInt(value: unknown): number {
  const num = asNumber(value);
  return num === null ? 0 : Math.max(0, Math.trunc(num));
}

function parseTranscript(transcriptPath: string): {
  userStep: JsonObject | null;
  plannerSteps: JsonObject[];
} {
  if (!transcriptPath || !existsSync(transcriptPath)) {
    return { userStep: null, plannerSteps: [] };
  }

  let raw: string;
  try {
    raw = readFileSync(transcriptPath, "utf8");
  } catch {
    return { userStep: null, plannerSteps: [] };
  }

  const entries: JsonObject[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isRecord(parsed)) {
        entries.push(parsed);
      }
    } catch {
      // Skip malformed lines.
    }
  }

  let explicitIdx: number | null = null;
  let anyUserIdx: number | null = null;
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (entry.type === "USER_INPUT") {
      anyUserIdx = i;
      if (entry.source === "USER_EXPLICIT") {
        explicitIdx = i;
      }
    }
  }

  const userIdx = explicitIdx ?? anyUserIdx;
  const userStep = userIdx !== null ? entries[userIdx] : null;
  const sliceStart = userIdx !== null ? userIdx + 1 : 0;

  const plannerSteps = entries
    .slice(sliceStart)
    .filter((entry) => entry.type === "PLANNER_RESPONSE");

  return { userStep, plannerSteps };
}

function turnKey(userStep: JsonObject | null, payload: JsonObject): string | number {
  if (userStep !== null && "step_index" in userStep) {
    const idx = userStep.step_index;
    if (typeof idx === "number" || typeof idx === "string") {
      return idx;
    }
  }
  const initSteps = asInt(payload.initialNumSteps);
  return `init:${initSteps}`;
}

function turnStatePath(convId: string): string {
  return join(stateDir(), "turns", `${sanitizeId(convId)}.json`);
}

function loadFreshSnapshot(filePath: string, nowSecs: number, maxAge: number): JsonObject | null {
  const snap = readJson(filePath);
  if (!snap) {
    return null;
  }
  const updatedAt = asNumber(snap.updated_at);
  if (updatedAt === null || !isRecord(snap.payload)) {
    return null;
  }
  if (nowSecs - updatedAt > maxAge) {
    return null;
  }
  return snap.payload;
}

function loadQuotaSnapshot(nowSecs: number): QuotaMap {
  const payload = loadFreshSnapshot(
    join(stateDir(), "statusline_latest.json"),
    nowSecs,
    quotaMaxAge(),
  );
  return payload ? extractQuotaMap(payload) : {};
}

function setsDisjoint(a: Set<string>, b: Set<string>): boolean {
  for (const item of a) {
    if (b.has(item)) {
      return false;
    }
  }
  return true;
}

function loadSessionSnapshot(
  hookPayload: JsonObject,
  convId: string,
  nowSecs: number,
): JsonObject | null {
  const root = stateDir();
  if (convId) {
    const direct = loadFreshSnapshot(
      join(root, "sessions", `${sanitizeId(convId)}.json`),
      nowSecs,
      quotaMaxAge(),
    );
    if (direct !== null) {
      return direct;
    }
  }

  const latest = loadFreshSnapshot(
    join(root, "statusline_latest.json"),
    nowSecs,
    FALLBACK_SESSION_MAX_AGE_SECS,
  );
  if (latest === null) {
    return null;
  }

  const snapConvId = extractConversationId(latest);
  if (snapConvId && convId && snapConvId !== convId) {
    return null;
  }
  if (snapConvId && !convId) {
    return null;
  }

  const snapDirs = extractWorkspaceDirs(latest);
  const hookDirs = extractWorkspaceDirs(hookPayload);
  if (snapDirs.size > 0 && hookDirs.size > 0 && setsDisjoint(snapDirs, hookDirs)) {
    return null;
  }

  return latest;
}

function shortBucketLabel(bucket: string): string {
  const lower = bucket.toLowerCase();
  if (lower.includes("5h")) {
    return "5h";
  }
  if (lower.includes("week")) {
    return "wk";
  }
  if (lower.includes("24h") || lower.includes("day")) {
    return "24h";
  }
  return bucket;
}

function formatQuotaSegment(
  startQuota: QuotaMap,
  endQuota: QuotaMap,
  models: string[],
): string | null {
  const buckets = selectQuotaBuckets(endQuota, models);
  if (buckets.length === 0) {
    return null;
  }

  const items: string[] = [];
  for (const bucket of buckets) {
    const endInfo = endQuota[bucket];
    const endRem = endInfo.remaining_fraction;
    const endPct = endRem * 100;
    const reset = formatResetCountdown(endInfo.reset_in_seconds);
    const resetSuffix = reset ? `, ${reset}` : "";

    const startInfo = startQuota[bucket];
    if (startInfo && typeof startInfo.remaining_fraction === "number") {
      const startRem = startInfo.remaining_fraction;
      if (startRem >= endRem) {
        const usedPct = (startRem - endRem) * 100;
        if (usedPct >= 0.05) {
          items.push(
            `${bucket} −${usedPct.toFixed(1)}% (${endPct.toFixed(1)}% left${resetSuffix})`,
          );
        } else if (usedPct > 0.0005) {
          items.push(`${bucket} −<0.1% (${endPct.toFixed(1)}% left${resetSuffix})`);
        } else {
          items.push(`${bucket} ${endPct.toFixed(1)}% left${resetSuffix}`);
        }
      } else {
        items.push(`${bucket} ${endPct.toFixed(1)}% left (reset${resetSuffix})`);
      }
    } else {
      items.push(`${bucket} ${endPct.toFixed(1)}% left${resetSuffix}`);
    }
  }

  return items.join(" · ");
}

function formatStatuslineQuotaDelta(
  startQuota: QuotaMap,
  endQuota: QuotaMap,
  models: string[],
): string | null {
  if (Object.keys(startQuota).length === 0) {
    return null;
  }
  const buckets = selectQuotaBuckets(endQuota, models);
  if (buckets.length === 0) {
    return null;
  }

  const moved: string[] = [];
  for (const bucket of buckets) {
    const startInfo = startQuota[bucket];
    if (!startInfo || typeof startInfo.remaining_fraction !== "number") {
      continue;
    }
    const startRem = startInfo.remaining_fraction;
    const endRem = endQuota[bucket].remaining_fraction;
    if (startRem <= endRem) {
      continue;
    }
    const usedPct = (startRem - endRem) * 100;
    const label = shortBucketLabel(bucket);
    if (usedPct >= 0.05) {
      moved.push(`−${usedPct.toFixed(1)}% ${label}`);
    } else if (usedPct > 0.0005) {
      moved.push(`−<0.1% ${label}`);
    }
  }

  return moved.length > 0 ? moved.join(", ") : null;
}

function formatCount(n: number, singular: string, plural?: string): string {
  const word = n === 1 ? singular : (plural ?? `${singular}s`);
  return `${n} ${word}`;
}

function coerceQuotaMap(raw: unknown): QuotaMap {
  if (!isRecord(raw)) {
    return {};
  }
  return extractQuotaMap({ quota: raw });
}

function handlePreInvocation(payload: JsonObject, nowSecs: number): JsonObject {
  const convId = extractConversationId(payload) ?? "default";
  const transcriptPath = typeof payload.transcriptPath === "string" ? payload.transcriptPath : "";
  const { userStep } = parseTranscript(transcriptPath);
  const key = turnKey(userStep, payload);

  const stateFile = turnStatePath(convId);
  const existing = readJson(stateFile);
  if (existing && existing.turn_key === key) {
    return {};
  }

  const sessionSnap = loadSessionSnapshot(payload, convId, nowSecs);
  const state: JsonObject = {
    turn_key: key,
    started_at: nowSecs,
    start_quota: loadQuotaSnapshot(nowSecs),
    start_cost_usd: sessionSnap ? extractCostUsd(sessionSnap) : null,
    printed_for_step: null,
    last_turn_status:
      existing && typeof existing.last_turn_status === "string" ? existing.last_turn_status : null,
  };
  atomicWriteJson(stateFile, state);
  return {};
}

function handlePostInvocation(payload: JsonObject, nowSecs: number): JsonObject {
  const convId = extractConversationId(payload) ?? "default";
  const transcriptPath = typeof payload.transcriptPath === "string" ? payload.transcriptPath : "";
  const { userStep, plannerSteps } = parseTranscript(transcriptPath);
  if (plannerSteps.length === 0) {
    return {};
  }

  const lastPlanner = plannerSteps[plannerSteps.length - 1];
  if (Array.isArray(lastPlanner.tool_calls) && lastPlanner.tool_calls.length > 0) {
    return {};
  }

  if (
    typeof lastPlanner.status === "string" &&
    INCOMPLETE_STATUSES.has(lastPlanner.status.toUpperCase())
  ) {
    return {};
  }

  const key = turnKey(userStep, payload);
  const stateFile = turnStatePath(convId);
  const state = readJson(stateFile);
  const stateMatches = Boolean(state && state.turn_key === key);

  const lastStepIdx = lastPlanner.step_index ?? null;
  if (stateMatches && lastStepIdx !== null && state?.printed_for_step === lastStepIdx) {
    return {};
  }

  let startedAt: number | null = null;
  if (stateMatches) {
    startedAt = asNumber(state?.started_at);
  }
  if (startedAt === null && userStep !== null) {
    startedAt = parseIso8601(userStep.created_at);
  }
  if (startedAt === null) {
    startedAt = parseIso8601(plannerSteps[0].created_at);
  }
  const durationSecs = startedAt !== null ? Math.max(0, nowSecs - startedAt) : 0;

  const invocations = plannerSteps.length;
  let totalTools = 0;
  let totalNewIn = 0;
  let totalCached = 0;
  let totalOut = 0;
  const perModel = new Map<string, ModelStats>();

  for (const step of plannerSteps) {
    if (Array.isArray(step.tool_calls)) {
      totalTools += step.tool_calls.length;
    }

    const newIn = asInt(step.input_tokens);
    const cached = asInt(step.cache_read_tokens);
    const out = asInt(step.output_tokens);
    totalNewIn += newIn;
    totalCached += cached;
    totalOut += out;

    const rawModel = step.model ?? payload.modelName;
    const modelName = typeof rawModel === "string" && rawModel.trim() ? rawModel.trim() : "unknown";
    let bucket = perModel.get(modelName);
    if (!bucket) {
      bucket = { calls: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0 };
      perModel.set(modelName, bucket);
    }
    bucket.calls += 1;
    bucket.inputTokens += newIn;
    bucket.cacheReadTokens += cached;
    bucket.outputTokens += out;
  }

  const parts: string[] = [
    "*Turn stats*",
    `**${formatDuration(durationSecs)}**`,
    formatCount(invocations, "call"),
  ];
  if (totalTools > 0) {
    parts.push(formatCount(totalTools, "tool"));
  }

  let hitPct: number | null = null;
  if (totalCached > 0) {
    hitPct = Math.round((totalCached / (totalNewIn + totalCached)) * 100);
    parts.push(`in ${formatTokens(totalNewIn)} (+${formatTokens(totalCached)} cached, ${hitPct}%)`);
  } else {
    parts.push(`in ${formatTokens(totalNewIn)}`);
  }
  parts.push(`out ${formatTokens(totalOut)}`);

  let costLabel: string | null = null;
  const sessionSnap = loadSessionSnapshot(payload, convId, nowSecs);
  if (sessionSnap !== null) {
    const ctxPct = extractContextPct(sessionSnap);
    if (ctxPct !== null) {
      parts.push(`ctx ${Math.round(ctxPct)}%`);
    }

    const endCost = extractCostUsd(sessionSnap);
    const startCost = stateMatches ? asNumber(state?.start_cost_usd) : null;
    if (endCost !== null && startCost !== null && endCost > startCost) {
      const deltaCost = endCost - startCost;
      costLabel = deltaCost >= 0.005 ? `~$${deltaCost.toFixed(2)}` : "~<$0.01";
      parts.push(costLabel);
    }
  }

  const endQuota = loadQuotaSnapshot(nowSecs);
  const startQuota = stateMatches ? coerceQuotaMap(state?.start_quota) : {};
  const modelList = [...perModel.keys()];
  if (modelList.length === 0 && typeof payload.modelName === "string") {
    modelList.push(payload.modelName);
  }
  const quotaStr = formatQuotaSegment(startQuota, endQuota, modelList);
  if (quotaStr) {
    parts.push(`quota ${quotaStr}`);
  }

  const lines = ["---", parts.join(" · ")];
  if (perModel.size > 1) {
    const modelSegments: string[] = [];
    for (const [modelName, stats] of perModel.entries()) {
      const mCalls = formatCount(stats.calls, "call");
      const mIn = formatTokens(stats.inputTokens);
      const mOut = formatTokens(stats.outputTokens);
      if (stats.cacheReadTokens > 0) {
        const mCached = formatTokens(stats.cacheReadTokens);
        modelSegments.push(
          `\`${modelName}\` (${mCalls} · in ${mIn} + ${mCached} cached · out ${mOut})`,
        );
      } else {
        modelSegments.push(`\`${modelName}\` (${mCalls} · in ${mIn} · out ${mOut})`);
      }
    }
    lines.push(`*Models:* ${modelSegments.join(" · ")}`);
  }

  let callSummary = formatCount(invocations, "call");
  if (totalTools > 0) {
    callSummary = `${callSummary}, ${formatCount(totalTools, "tool")}`;
  }

  const statusDetails: string[] = [callSummary];
  if (perModel.size > 1) {
    statusDetails.push(`${perModel.size} models`);
  }
  if (hitPct !== null) {
    statusDetails.push(
      `${formatTokens(totalNewIn)} in (+${formatTokens(totalCached)}, ${hitPct}% cached) / ${formatTokens(totalOut)} out`,
    );
  } else {
    statusDetails.push(`${formatTokens(totalNewIn)} in / ${formatTokens(totalOut)} out`);
  }
  if (costLabel) {
    statusDetails.push(costLabel);
  }
  const quotaDelta = formatStatuslineQuotaDelta(startQuota, endQuota, modelList);
  if (quotaDelta) {
    statusDetails.push(quotaDelta);
  }

  const updatedState: JsonObject = stateMatches
    ? { ...state }
    : { turn_key: key, started_at: startedAt };
  updatedState.printed_for_step = lastStepIdx;
  updatedState.last_turn_status = `last ${formatDuration(durationSecs)} (${statusDetails.join(" · ")})`;
  atomicWriteJson(stateFile, updatedState);

  const mode = inlineMode();
  if (mode === "off") {
    return {};
  }

  const markdown = lines.join("\n");
  if (mode === "system_message") {
    return { injectSteps: [{ systemMessage: { systemMessage: markdown } }] };
  }

  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: "",
          metadata: {
            user_markdown: markdown,
          },
        },
      },
    ],
  };
}

function main(): number {
  const raw = readStdinBytes().toString("utf8").trim();
  if (!raw) {
    process.stdout.write("{}\n");
    return 0;
  }

  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed)) {
    process.stdout.write("{}\n");
    return 0;
  }

  const nowSecs = Date.now() / 1000;
  let result: JsonObject = {};
  if (parsed.hookEventName === "PreInvocation") {
    result = handlePreInvocation(parsed, nowSecs);
  } else if (parsed.hookEventName === "PostInvocation") {
    result = handlePostInvocation(parsed, nowSecs);
  }

  process.stdout.write(`${JSON.stringify(result)}\n`);
  return 0;
}

try {
  process.exitCode = main();
} catch {
  process.stdout.write("{}\n");
  process.exitCode = 0;
}
