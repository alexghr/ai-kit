#!/usr/bin/env node
/**
 * Companion /statusline bridge for the agy turn-stats plugin.
 *
 * Caches live statusLine JSON telemetry (quota, context window, cost) for the
 * turn-stats hooks, and optionally renders a compact status bar, stays silent
 * (for stack_with_default: true), or wraps an existing statusline command.
 */

import { spawnSync } from "node:child_process";
import { join } from "node:path";
import process from "node:process";
import {
  atomicWriteJson,
  extractContextPct,
  extractConversationId,
  extractCostUsd,
  extractQuotaMap,
  extractSessionTokens,
  formatResetCountdown,
  formatTokens,
  isRecord,
  readJson,
  readStdinBytes,
  sanitizeId,
  selectQuotaBuckets,
  stateDir,
  type JsonObject,
} from "./stats_common.mts";

interface CliOptions {
  silent: boolean;
  wrap: string;
}

function parseArgs(argv: string[]): CliOptions {
  let silent = false;
  let wrap = (process.env.AGY_TURN_STATS_WRAP_STATUSLINE ?? "").trim();

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--silent") {
      silent = true;
    } else if (arg === "--wrap" && i + 1 < argv.length) {
      wrap = argv[i + 1].trim();
      i += 1;
    } else if (arg.startsWith("--wrap=")) {
      wrap = arg.slice("--wrap=".length).trim();
    }
  }

  return { silent, wrap };
}

function extractModelLabel(payload: JsonObject): string | null {
  const model = payload.model;
  if (typeof model === "string" && model.trim()) {
    return model.trim();
  }
  if (isRecord(model)) {
    for (const key of ["display_name", "displayName", "id"]) {
      const val = model[key];
      if (typeof val === "string" && val.trim()) {
        return val.trim();
      }
    }
  }
  return null;
}

function renderStatusline(payload: JsonObject): string {
  const parts: string[] = [];

  const modelLabel = extractModelLabel(payload);
  if (modelLabel) {
    parts.push(modelLabel);
  }

  const ctxPct = extractContextPct(payload);
  if (ctxPct !== null) {
    parts.push(`ctx ${Math.round(ctxPct)}%`);
  }

  let lastTurnStatus: string | null = null;
  const convId = extractConversationId(payload);
  if (convId) {
    const turnState = readJson(join(stateDir(), "turns", `${sanitizeId(convId)}.json`));
    if (turnState && typeof turnState.last_turn_status === "string") {
      const candidate = turnState.last_turn_status.trim();
      if (candidate) {
        lastTurnStatus = candidate;
      }
    }
  }

  if (lastTurnStatus) {
    parts.push(lastTurnStatus);
  } else {
    const sessionTokens = extractSessionTokens(payload);
    if (sessionTokens !== null && sessionTokens[0] + sessionTokens[1] > 0) {
      parts.push(`${formatTokens(sessionTokens[0])} in / ${formatTokens(sessionTokens[1])} out`);
    }
  }

  const quota = extractQuotaMap(payload);
  const models = modelLabel ? [modelLabel] : [];
  for (const bucket of selectQuotaBuckets(quota, models)) {
    const info = quota[bucket];
    const pct = Math.round(info.remaining_fraction * 100);
    const reset = formatResetCountdown(info.reset_in_seconds);
    if (reset) {
      parts.push(`${bucket} ${pct}% (${reset})`);
    } else {
      parts.push(`${bucket} ${pct}%`);
    }
  }

  const costUsd = extractCostUsd(payload);
  if (costUsd !== null && costUsd > 0) {
    parts.push(`$${costUsd.toFixed(2)}`);
  }

  return parts.join(" · ");
}

function cachePayload(payload: JsonObject, nowSecs: number): void {
  const root = stateDir();
  const snapshot: JsonObject = { updated_at: nowSecs, payload };
  atomicWriteJson(join(root, "statusline_latest.json"), snapshot);

  const convId = extractConversationId(payload);
  if (convId) {
    atomicWriteJson(join(root, "sessions", `${sanitizeId(convId)}.json`), snapshot);
  }
}

function runWrapped(command: string, rawStdin: Buffer): number {
  const proc = spawnSync("sh", ["-c", command], {
    input: rawStdin,
    stdio: ["pipe", "pipe", "ignore"],
    timeout: 4000,
  });
  if (proc.stdout && proc.stdout.length > 0) {
    process.stdout.write(proc.stdout);
  }
  return proc.status ?? 0;
}

function main(): number {
  const options = parseArgs(process.argv.slice(2));
  const rawBytes = readStdinBytes();

  let payload: JsonObject | null = null;
  if (rawBytes.length > 0) {
    try {
      const parsed: unknown = JSON.parse(rawBytes.toString("utf8"));
      if (isRecord(parsed)) {
        payload = parsed;
      }
    } catch {
      payload = null;
    }
  }

  if (payload !== null) {
    try {
      cachePayload(payload, Date.now() / 1000);
    } catch {
      // Never break statusline rendering on cache errors.
    }
  }

  if (options.wrap) {
    return runWrapped(options.wrap, rawBytes);
  }

  if (options.silent || payload === null) {
    return 0;
  }

  const line = renderStatusline(payload);
  if (line) {
    process.stdout.write(`${line}\n`);
  }
  return 0;
}

try {
  process.exitCode = main();
} catch {
  process.exitCode = 0;
}
