import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { MinionSpawnTool } = await jiti.import("../extensions/minion/tools/minion_spawn.ts");
const { MinionPromptTool } = await jiti.import("../extensions/minion/tools/minion_prompt.ts");
const { MinionStatusTool } = await jiti.import("../extensions/minion/tools/minion_status.ts");
const { MinionCancelTool } = await jiti.import("../extensions/minion/tools/minion_cancel.ts");
const { AgentSessionFactory } = await jiti.import("../extensions/minion/session.ts");
const { MinionRegistry } = await jiti.import("../extensions/minion/minion_registry.ts");

const MINION_ENTRY = fileURLToPath(new URL("../extensions/minion/index.ts", import.meta.url));

// Use real AgentSessions with a controllable provider. No model or MCP network calls are made.
async function harness(t) {
  const root = await mkdtemp(join(tmpdir(), "pi-minion-test-"));
  const cwd = join(root, "work");
  const agentDir = join(root, "agent");
  await mkdir(cwd);
  await mkdir(agentDir);

  const mcpServerPath = join(root, "mcp-server.mjs");
  await writeFile(
    mcpServerPath,
    `import readline from "node:readline";
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("close", () => process.exit(0));
      rl.on("line", (line) => {
        const message = JSON.parse(line);
        if (message.id === undefined) return;
        let result;
        switch (message.method) {
          case "initialize":
            result = {
              protocolVersion: message.params.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: "test", version: "1.0.0" },
            };
            break;
          case "ping":
            result = {};
            break;
          case "tools/list":
            result = {
              tools: [
                {
                  name: "echo",
                  description: "Echo text.",
                  inputSchema: {
                    type: "object",
                    properties: { text: { type: "string" } },
                    required: ["text"],
                  },
                  annotations: { readOnlyHint: true },
                },
                {
                  name: "delete",
                  description: "Delete things.",
                  inputSchema: { type: "object", properties: {} },
                  annotations: { readOnlyHint: false, destructiveHint: true },
                },
              ],
            };
            break;
          case "tools/call":
            result = {
              content: [{ type: "text", text: "mcp " + message.params.name + ": " + (message.params.arguments?.text ?? "done") }],
              isError: false,
            };
            break;
          default:
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } }) + "\\n");
            return;
        }
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\\n");
      });`,
  );
  const extensionPath = join(root, "test-tools.js");
  await writeFile(
    extensionPath,
    `export default function(pi) {
      pi.registerTool({
        name: "needs_permission",
        label: "Needs permission",
        description: "A tool guarded by a confirmation prompt.",
        parameters: { type: "object", properties: {} },
        async execute() {
          return { content: [{ type: "text", text: "allowed" }], details: {} };
        },
      });
      pi.on("tool_call", async (event, ctx) => {
        if (event.toolName !== "needs_permission") return;
        const allowed = await ctx.ui.confirm("Permission", "Allow this tool?");
        if (!allowed) {
          return { block: true, reason: "Permission denied by non-interactive minion" };
        }
      });
    }`,
  );

  const model = {
    api: "test",
    provider: "test",
    id: "test",
    name: "Test model",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 16_384,
  };
  let request = Promise.withResolvers();
  let activeRequest;
  const provider = {
    id: "test",
    name: "Test",
    auth: { apiKey: { name: "Test", resolve: async () => ({ auth: {} }) } },
    getModels: () => [model],
    stream: streamSimple,
    streamSimple,
  };

  function streamSimple(_model, context, options) {
    const stream = createAssistantMessageEventStream();
    const current = {
      context,
      signal: options?.signal,
      finish(stopReason, content = "") {
        if (activeRequest === current) {
          activeRequest = undefined;
        }
        stream.end({
          role: "assistant",
          api: model.api,
          provider: model.provider,
          model: model.id,
          content: typeof content === "string" ? [{ type: "text", text: content }] : content,
          stopReason,
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          timestamp: Date.now(),
        });
      },
    };
    activeRequest = current;
    request.resolve(current);
    return stream;
  }

  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: null,
    refreshOnCreate: false,
  });
  modelRuntime.registerNativeProvider(provider);
  await modelRuntime.refresh({ allowNetwork: false });

  const sessionFactory = new AgentSessionFactory(MINION_ENTRY, {
    agentDir,
    modelRuntime,
    // Include the entry itself to verify that recursive delegation is filtered out.
    additionalExtensionPaths: [MINION_ENTRY, extensionPath],
    loadMcpConfig: () => ({
      servers: [
        {
          name: "test",
          config: {
            command: process.execPath,
            args: [mcpServerPath],
            exposure: "direct",
          },
          source: mcpServerPath,
        },
      ],
      errors: [],
    }),
  });
  const minions = new MinionRegistry(sessionFactory);
  const tools = [
    new MinionSpawnTool(minions),
    new MinionPromptTool(minions),
    new MinionStatusTool(minions),
    new MinionCancelTool(minions),
  ];
  const toolRegistry = new Map(tools.map((tool) => [tool.name, tool]));
  const ctx = {
    cwd,
    model,
    modelRegistry: {
      getAll: () => [model],
      getProvider: () => provider,
    },
  };

  t.after(async () => {
    activeRequest?.finish("aborted");
    await minions.dispose();
    await rm(root, { recursive: true, force: true });
  });

  return {
    call(name, args, signal) {
      return toolRegistry.get(name).execute("call", args, signal, undefined, ctx);
    },
    async nextRequest() {
      const current = await request.promise;
      request = Promise.withResolvers();
      return current;
    },
  };
}

test("a status wait can be interrupted without cancelling the background run or other waiters", async (t) => {
  const { call, nextRequest } = await harness(t);
  const owner = new AbortController();
  const start = await call("minion_start", { prompt: "task", background: true }, owner.signal);
  const { id } = start.details;
  const request = await nextRequest();
  owner.abort();
  assert.match((await call("minion_status", { id })).content[0].text, /Minion status: running/);
  const waiter = new AbortController();
  const interrupted = call("minion_status", { id, wait: true }, waiter.signal);
  const surviving = call("minion_status", { id, wait: true });
  waiter.abort();
  await assert.rejects(interrupted, { name: "AbortError" });
  assert.equal(request.signal.aborted, false);

  request.finish("stop", "done");
  const result = await surviving;
  assert.match(result.content[0].text, /Result status: fulfilled/);
  assert.match(result.content[0].text, /done$/);
  assert.deepEqual(await call("minion_status", { id, wait: true }), result);
  assert.deepEqual(await call("minion_cancel", { id }), result);
});

test("cancel stops only this run, waits for it to settle, and preserves the conversation", async (t) => {
  const { call, nextRequest } = await harness(t);
  const {
    details: { id },
  } = await call("minion_start", { prompt: "remember cedar", background: true });
  const first = await nextRequest();
  await assert.rejects(call("minion_cancel", { id }, AbortSignal.abort()), { name: "AbortError" });
  assert.equal(first.signal.aborted, false);
  const waiting = call("minion_status", { id, wait: true });
  const cancelling = call("minion_cancel", { id });
  assert.equal(first.signal.aborted, true);
  await assert.rejects(call("minion_prompt", { id, prompt: "too soon" }), /busy/);
  first.finish("aborted");
  const cancelled = await cancelling;
  assert.match(cancelled.content[0].text, /Result status: cancelled/);
  assert.deepEqual(await waiting, cancelled);

  const followUp = call("minion_prompt", { id, prompt: "continue" });
  const second = await nextRequest();
  assert.match(JSON.stringify(second.context.messages), /remember cedar/);
  assert.equal(second.signal.aborted, false);
  second.finish("stop", "continued");
  assert.match((await followUp).content[0].text, /Result status: fulfilled/);
});

test("minions use native MCP without parent proxies or recursive delegation", async (t) => {
  const { call, nextRequest } = await harness(t);
  const start = call("minion_start", { prompt: "check the dashboard", background: true });
  const first = await nextRequest();
  const declared = JSON.stringify(first.context);
  assert.match(declared, /mcp__test__echo/);
  assert.match(declared, /mcp__test__delete/);
  assert.match(declared, /minion_report_progress/);
  assert.doesNotMatch(declared, /minion_start/);

  first.finish("toolUse", [
    { type: "toolCall", id: "call-1", name: "mcp__test__echo", arguments: { text: "hi" } },
  ]);
  const second = await nextRequest();
  assert.match(JSON.stringify(second.context.messages), /mcp echo: hi/);

  second.finish("stop", "done");
  const result = await start;
  assert.match(
    (await call("minion_status", { id: result.details.id, wait: true })).content[0].text,
    /done$/,
  );
});

test("permission prompts are denied in non-interactive minions", async (t) => {
  const { call, nextRequest } = await harness(t);
  const start = call("minion_start", { prompt: "clean up", background: true });
  const first = await nextRequest();
  assert.match(JSON.stringify(first.context), /needs_permission/);

  first.finish("toolUse", [
    { type: "toolCall", id: "call-1", name: "needs_permission", arguments: {} },
  ]);
  const second = await nextRequest();
  assert.match(
    JSON.stringify(second.context.messages),
    /Permission denied by non-interactive minion/,
  );

  second.finish("stop", "done");
  const result = await start;
  assert.match(
    (await call("minion_status", { id: result.details.id, wait: true })).content[0].text,
    /done$/,
  );
});

for (const partial of ["unfinished sentence", ""]) {
  test(`token limit is reported as truncated, including with ${partial ? "partial" : "no"} text`, async (t) => {
    const { call, nextRequest } = await harness(t);
    const start = call("minion_start", { prompt: "task" });
    (await nextRequest()).finish("length", partial);
    const result = await start;
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Result status: truncated/);
    assert.match(result.content[0].text, /token limit/);
    if (partial) {
      assert.ok(result.content[0].text.endsWith(partial));
    }
    assert.deepEqual(await call("minion_status", { id: result.details.id }), result);
  });
}
