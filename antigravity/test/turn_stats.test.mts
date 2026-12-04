import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const PLUGIN_ROOT = fileURLToPath(new URL("../turn-stats", import.meta.url));
const TURN_STATS_SCRIPT = join(PLUGIN_ROOT, "scripts", "turn_stats.mts");
const STATUSLINE_SCRIPT = join(PLUGIN_ROOT, "scripts", "statusline_bridge.mts");

function withTempDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "agy-turn-stats-test-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function writeTranscript(filePath: string, entries: Record<string, unknown>[]): void {
  writeFileSync(filePath, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`, "utf8");
}

function runHook(
  payload: Record<string, unknown>,
  stateDir: string,
  options: {
    inlineMode?: "off" | "user_markdown" | "system_message";
    scriptPath?: string;
  } = {},
): Record<string, unknown> {
  const env: NodeJS.ProcessEnv = { ...process.env, AGY_TURN_STATS_STATE_DIR: stateDir };
  delete env.AGY_TURN_STATS_INLINE_MODE;
  if (options.inlineMode !== undefined) {
    env.AGY_TURN_STATS_INLINE_MODE = options.inlineMode;
  }

  const proc = spawnSync(process.execPath, [options.scriptPath ?? TURN_STATS_SCRIPT], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    env,
  });
  assert.equal(proc.status, 0, `hook exited ${proc.status}: ${proc.stderr}`);
  return JSON.parse(proc.stdout) as Record<string, unknown>;
}

function runStatusline(
  payload: Record<string, unknown> | string,
  stateDir: string,
  options: { args?: string[]; scriptPath?: string } = {},
): SpawnSyncReturns<string> {
  const env: NodeJS.ProcessEnv = { ...process.env, AGY_TURN_STATS_STATE_DIR: stateDir };
  const rawInput = typeof payload === "string" ? payload : JSON.stringify(payload);
  return spawnSync(
    process.execPath,
    [options.scriptPath ?? STATUSLINE_SCRIPT, ...(options.args ?? [])],
    {
      input: rawInput,
      encoding: "utf8",
      env,
    },
  );
}

function extractUserMarkdown(result: Record<string, unknown>): string {
  const steps = result.injectSteps as Array<{
    systemMessage: { systemMessage: string; metadata?: Record<string, string> };
  }>;
  assert.ok(
    Array.isArray(steps) && steps.length === 1,
    `unexpected result: ${JSON.stringify(result)}`,
  );
  const sm = steps[0].systemMessage;
  assert.equal(sm.systemMessage, "");
  const md = sm.metadata?.user_markdown;
  assert.ok(typeof md === "string" && md.length > 0);
  return md;
}

test("single invocation without statusline bridge (user_markdown mode)", () => {
  withTempDir((root) => {
    const state = join(root, "state");
    const transcript = join(root, "transcript.jsonl");
    const user0 = {
      step_index: 0,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      status: "DONE",
      created_at: "2026-12-04T12:00:00Z",
    };

    writeTranscript(transcript, [user0]);
    const pre = runHook(
      {
        hookEventName: "PreInvocation",
        conversationId: "conv-1",
        transcriptPath: transcript,
        modelName: "gemini-4-neon-xhigh",
      },
      state,
    );
    assert.deepEqual(pre, {});

    writeTranscript(transcript, [
      user0,
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-04T12:00:01Z",
        model: "gemini-4-neon-xhigh",
        input_tokens: 12655,
        cache_read_tokens: 0,
        output_tokens: 516,
      },
    ]);

    const post = runHook(
      {
        hookEventName: "PostInvocation",
        conversationId: "conv-1",
        transcriptPath: transcript,
        modelName: "gemini-4-neon-xhigh",
      },
      state,
      { inlineMode: "user_markdown" },
    );
    const md = extractUserMarkdown(post);
    assert.match(md, /\*Turn stats\*/);
    assert.match(md, /1 call/);
    assert.doesNotMatch(md, /tool/);
    assert.match(md, /in 12\.7k/);
    assert.match(md, /out 516/);
    assert.doesNotMatch(md, /quota/);
    assert.doesNotMatch(md, /\*Models:\*/);
  });
});

test("multi-invocation tool calls, cache hit rate, and idempotency", () => {
  withTempDir((root) => {
    const state = join(root, "state");
    const transcript = join(root, "transcript.jsonl");
    const userStep = {
      step_index: 0,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      status: "DONE",
      created_at: "2026-12-04T12:00:00Z",
    };
    const step1 = {
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-12-04T12:00:01Z",
      model: "gemini-4-neon-xhigh",
      input_tokens: 12655,
      cache_read_tokens: 0,
      output_tokens: 500,
      tool_calls: [{ name: "read_file" }, { name: "read_file" }],
    };

    writeTranscript(transcript, [userStep]);
    runHook(
      { hookEventName: "PreInvocation", conversationId: "conv-2", transcriptPath: transcript },
      state,
    );

    writeTranscript(transcript, [userStep, step1]);
    const midPost = runHook(
      { hookEventName: "PostInvocation", conversationId: "conv-2", transcriptPath: transcript },
      state,
      { inlineMode: "user_markdown" },
    );
    assert.deepEqual(midPost, {});

    const step2 = {
      step_index: 4,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-12-04T12:00:05Z",
      model: "gemini-4-neon-xhigh",
      input_tokens: 3445,
      cache_read_tokens: 12655,
      output_tokens: 700,
    };
    writeTranscript(transcript, [userStep, step1, step2]);
    const finalPost = runHook(
      { hookEventName: "PostInvocation", conversationId: "conv-2", transcriptPath: transcript },
      state,
      { inlineMode: "user_markdown" },
    );
    const md = extractUserMarkdown(finalPost);
    assert.match(md, /2 calls/);
    assert.match(md, /2 tools/);
    assert.ok(md.includes("in 16.1k (+12.7k cached, 44%)"));
    assert.ok(md.includes("out 1.2k"));

    const dupPost = runHook(
      { hookEventName: "PostInvocation", conversationId: "conv-2", transcriptPath: transcript },
      state,
      { inlineMode: "user_markdown" },
    );
    assert.deepEqual(dupPost, {});
  });
});

test("multi-model plan+execute preserves baseline across phases", () => {
  withTempDir((root) => {
    const state = join(root, "state");
    const transcript = join(root, "transcript.jsonl");
    runStatusline(
      {
        conversation_id: "conv-pe",
        quota: { "gemini-5h": { remaining_fraction: 0.9, reset_in_seconds: 3600 } },
      },
      state,
    );

    const userStep = {
      step_index: 0,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      status: "DONE",
      created_at: "2026-12-04T12:00:00Z",
    };
    writeTranscript(transcript, [userStep]);
    runHook(
      { hookEventName: "PreInvocation", conversationId: "conv-pe", transcriptPath: transcript },
      state,
    );

    const planStep = {
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      model: "gemini-4-neon-xhigh",
      input_tokens: 10000,
      cache_read_tokens: 0,
      output_tokens: 1000,
      tool_calls: [{ name: "exit_plan_mode" }],
    };
    writeTranscript(transcript, [userStep, planStep]);
    runStatusline(
      {
        conversation_id: "conv-pe",
        quota: { "gemini-5h": { remaining_fraction: 0.895, reset_in_seconds: 3590 } },
      },
      state,
    );

    // Same user_step (step_index 0): baseline quota (0.90) must be preserved.
    runHook(
      { hookEventName: "PreInvocation", conversationId: "conv-pe", transcriptPath: transcript },
      state,
    );

    const execStep = {
      step_index: 3,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      model: "gemini-3-flash",
      input_tokens: 5000,
      cache_read_tokens: 10000,
      output_tokens: 800,
    };
    writeTranscript(transcript, [userStep, planStep, execStep]);
    runStatusline(
      {
        conversation_id: "conv-pe",
        quota: { "gemini-5h": { remaining_fraction: 0.89, reset_in_seconds: 3580 } },
      },
      state,
    );

    const post = runHook(
      { hookEventName: "PostInvocation", conversationId: "conv-pe", transcriptPath: transcript },
      state,
      { inlineMode: "user_markdown" },
    );
    const md = extractUserMarkdown(post);
    assert.ok(md.includes("quota gemini-5h −1.0% (89.0% left, 1h)"));
    assert.ok(md.includes("*Models:*"));
    assert.ok(md.includes("`gemini-4-neon-xhigh` (1 call · in 10k · out 1k)"));
    assert.ok(md.includes("`gemini-3-flash` (1 call · in 5k + 10k cached · out 800)"));
  });
});

test("multi-turn transcript counts only latest user turn", () => {
  withTempDir((root) => {
    const state = join(root, "state");
    const transcript = join(root, "transcript.jsonl");
    writeTranscript(transcript, [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE" },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        model: "gemini-4-neon-xhigh",
        input_tokens: 50000,
        cache_read_tokens: 0,
        output_tokens: 5000,
      },
      { step_index: 2, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE" },
      {
        step_index: 3,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        model: "gemini-4-neon-xhigh",
        input_tokens: 2000,
        cache_read_tokens: 55000,
        output_tokens: 300,
      },
    ]);

    const post = runHook(
      { hookEventName: "PostInvocation", conversationId: "conv-mt", transcriptPath: transcript },
      state,
      { inlineMode: "user_markdown" },
    );
    const md = extractUserMarkdown(post);
    assert.ok(md.includes("1 call"));
    assert.ok(md.includes("in 2k (+55k cached, 96%)"));
    assert.ok(md.includes("out 300"));
  });
});

test("default statusline-only mode, enriched last-turn stats, and system_message mode", () => {
  withTempDir((root) => {
    const state = join(root, "state");
    const transcript = join(root, "transcript.jsonl");
    const user0 = { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE" };
    writeTranscript(transcript, [user0]);

    runStatusline(
      {
        conversation_id: "conv-sl",
        cost: { total_usd: 0.1 },
        quota: {
          "gemini-5h": { remaining_fraction: 0.9, reset_in_seconds: 3600 },
          "gemini-weekly": { remaining_fraction: 0.94, reset_in_seconds: 518400 },
          "3p-5h": { remaining_fraction: 1.0, reset_in_seconds: 0 },
        },
      },
      state,
    );
    runHook(
      { hookEventName: "PreInvocation", conversationId: "conv-sl", transcriptPath: transcript },
      state,
    );

    runStatusline(
      {
        conversation_id: "conv-sl",
        model: { display_name: "Orchestrator (Neon)" },
        context_window: { used_percentage: 22.0 },
        cost: { total_usd: 0.14 },
        quota: {
          "gemini-5h": { remaining_fraction: 0.896, reset_in_seconds: 3590 },
          "gemini-weekly": { remaining_fraction: 0.939, reset_in_seconds: 518390 },
          "3p-5h": { remaining_fraction: 1.0, reset_in_seconds: 0 },
        },
      },
      state,
    );

    writeTranscript(transcript, [
      user0,
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        model: "gemini-4-neon-xhigh",
        input_tokens: 10000,
        cache_read_tokens: 0,
        output_tokens: 700,
        tool_calls: [{ name: "read_file" }, { name: "exit_plan_mode" }],
      },
      {
        step_index: 3,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        model: "gemini-4-neon-medium",
        input_tokens: 6100,
        cache_read_tokens: 28700,
        output_tokens: 1000,
      },
    ]);

    const postDefault = runHook(
      { hookEventName: "PostInvocation", conversationId: "conv-sl", transcriptPath: transcript },
      state,
    );
    assert.deepEqual(postDefault, {});

    const slOut = runStatusline(
      {
        conversation_id: "conv-sl",
        model: { display_name: "Orchestrator (Neon)" },
        context_window: { used_percentage: 22.0 },
        quota: {
          "gemini-5h": { remaining_fraction: 0.896, reset_in_seconds: 3590 },
          "gemini-weekly": { remaining_fraction: 0.939, reset_in_seconds: 518390 },
          "3p-5h": { remaining_fraction: 1.0, reset_in_seconds: 0 },
        },
      },
      state,
    );
    assert.equal(slOut.status, 0);
    assert.ok(slOut.stdout.includes("2 calls, 2 tools"));
    assert.ok(slOut.stdout.includes("2 models"));
    assert.ok(slOut.stdout.includes("16.1k in (+28.7k, 64% cached) / 1.7k out"));
    assert.ok(slOut.stdout.includes("~$0.04"));
    assert.ok(slOut.stdout.includes("−0.4% 5h, −0.1% wk"));
    assert.ok(slOut.stdout.includes("gemini-5h 90% (1h)"));
    assert.ok(slOut.stdout.includes("gemini-weekly 94% (6d)"));
    assert.ok(!slOut.stdout.includes("3p-5h"));

    // system_message mode emits plain systemMessage without metadata.
    const user4 = { step_index: 4, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE" };
    const step5 = {
      step_index: 5,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      model: "gemini-4-neon-high",
      input_tokens: 1200,
      cache_read_tokens: 0,
      output_tokens: 200,
    };
    writeTranscript(transcript, [user0, user4, step5]);
    const postSys = runHook(
      { hookEventName: "PostInvocation", conversationId: "conv-sl", transcriptPath: transcript },
      state,
      { inlineMode: "system_message" },
    );
    const steps = postSys.injectSteps as Array<{ systemMessage: Record<string, unknown> }>;
    assert.ok(Array.isArray(steps) && steps.length === 1);
    assert.equal("metadata" in steps[0].systemMessage, false);
    assert.ok(String(steps[0].systemMessage.systemMessage).includes("*Turn stats*"));
  });
});

test("Orchestrator (Neon), 3p-* filtering, zero reset suppression, and session token fallback", () => {
  withTempDir((root) => {
    const state = join(root, "state");
    const quota = {
      "3p-5h": { remaining_fraction: 1.0, reset_in_seconds: 0 },
      "3p-weekly": { remaining_fraction: 1.0, reset_in_seconds: 0 },
      "gemini-5h": { remaining_fraction: 0.79, reset_in_seconds: 5655 },
      "gemini-weekly": { remaining_fraction: 0.95, reset_in_seconds: 592455 },
    };

    const slNeon = runStatusline(
      {
        conversation_id: "conv-neon",
        model: { id: "Orchestrator (Neon)", display_name: "Orchestrator (Neon)" },
        context_window: {
          used_percentage: 17.1,
          total_input_tokens: 180284,
          total_output_tokens: 58947,
        },
        quota,
      },
      state,
    );
    assert.equal(slNeon.status, 0);
    assert.ok(slNeon.stdout.includes("180.3k in / 58.9k out"));
    assert.ok(slNeon.stdout.includes("gemini-5h 79% (2h)"));
    assert.ok(slNeon.stdout.includes("gemini-weekly 95% (7d)"));
    assert.ok(!slNeon.stdout.includes("3p-5h"));

    const slClaude = runStatusline(
      {
        conversation_id: "conv-claude",
        model: { display_name: "Claude Sonnet" },
        quota,
      },
      state,
    );
    assert.equal(slClaude.status, 0);
    assert.ok(slClaude.stdout.includes("3p-5h 100%"));
    assert.ok(slClaude.stdout.includes("3p-weekly 100%"));
    assert.ok(!slClaude.stdout.includes("<1m"));
    assert.ok(!slClaude.stdout.includes("gemini-5h"));
  });
});

test("statusline --silent and --wrap modes", () => {
  withTempDir((root) => {
    const state = join(root, "state");
    const payload = {
      conversation_id: "conv-w",
      model: { display_name: "Gemini" },
      quota: { "gemini-5h": { remaining_fraction: 0.85, reset_in_seconds: 1800 } },
    };

    const silent = runStatusline(payload, state, { args: ["--silent"] });
    assert.equal(silent.status, 0);
    assert.equal(silent.stdout, "");
    assert.equal(existsSync(join(state, "statusline_latest.json")), true);

    const wrapped = runStatusline(payload, state, {
      args: [
        "--wrap",
        `${JSON.stringify(process.execPath)} -e 'const fs=require("node:fs");const d=JSON.parse(fs.readFileSync(0,"utf8"));console.log("wrapped:"+d.model.display_name)'`,
      ],
    });
    assert.equal(wrapped.status, 0);
    assert.equal(wrapped.stdout.trim(), "wrapped:Gemini");
  });
});

test("multi-session isolation keeps ctx/cost per conversation while sharing global quota", () => {
  withTempDir((root) => {
    const state = join(root, "state");
    const transcript = join(root, "transcript.jsonl");
    writeTranscript(transcript, [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE" },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        model: "gemini-4-neon-xhigh",
        input_tokens: 1000,
        cache_read_tokens: 0,
        output_tokens: 100,
      },
    ]);

    runStatusline(
      {
        conversation_id: "conv-B",
        workspace: { current_dir: "/tmp/other-project" },
        context_window: { used_percentage: 88.0 },
        cost: { total_usd: 9.99 },
        quota: { "gemini-5h": { remaining_fraction: 0.8, reset_in_seconds: 3600 } },
      },
      state,
    );

    const post = runHook(
      {
        hookEventName: "PostInvocation",
        conversationId: "conv-A",
        cwd: "/tmp/my-project",
        transcriptPath: transcript,
      },
      state,
      { inlineMode: "user_markdown" },
    );
    const md = extractUserMarkdown(post);
    assert.ok(!md.includes("ctx 88%"));
    assert.ok(!md.includes("9.99"));
    assert.ok(md.includes("quota gemini-5h 80.0% left, 1h"));
  });
});

test("corrupt stdin, missing transcript, and standalone installed copy without package.json", () => {
  withTempDir((root) => {
    const state = join(root, "state");
    const env: NodeJS.ProcessEnv = { ...process.env, AGY_TURN_STATS_STATE_DIR: state };

    const badHook = spawnSync(process.execPath, [TURN_STATS_SCRIPT], {
      input: "{not valid json",
      encoding: "utf8",
      env,
    });
    assert.equal(badHook.status, 0);
    assert.deepEqual(JSON.parse(badHook.stdout), {});

    const missing = runHook(
      {
        hookEventName: "PostInvocation",
        conversationId: "conv-missing",
        transcriptPath: join(root, "missing.jsonl"),
      },
      state,
    );
    assert.deepEqual(missing, {});

    const badStatusline = runStatusline("not json at all", state);
    assert.equal(badStatusline.status, 0);
    assert.equal(badStatusline.stdout, "");

    // Simulate agy plugin install copying only turn-stats/ into a directory with no package.json.
    const installedDir = join(root, "installed-turn-stats");
    cpSync(PLUGIN_ROOT, installedDir, { recursive: true });
    const slStandalone = runStatusline(
      {
        conversation_id: "conv-standalone",
        model: { display_name: "Gemini 4 Neon (High)" },
        context_window: { used_percentage: 5.0 },
      },
      state,
      { scriptPath: join(installedDir, "scripts", "statusline_bridge.mts") },
    );
    assert.equal(slStandalone.status, 0, slStandalone.stderr);
    assert.equal(slStandalone.stderr, "");
    assert.equal(slStandalone.stdout.trim(), "Gemini 4 Neon (High) · ctx 5%");
  });
});
