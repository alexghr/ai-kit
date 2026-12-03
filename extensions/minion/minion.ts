import {
  Agent,
  type AgentToolResult,
  type AgentTool,
  type ThinkingLevel,
} from "@earendil-works/pi-agent-core";
import { contentText, TextContent, type Model } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import { ReportProgressTool } from "./agent_tools/minion_report_progress";

type MinionReply = { status: "fulfilled" | "cancelled" | "truncated"; text: string };
type MinionResult = AgentToolResult<{ id: string }>;

export class Minion {
  static readonly SYSTEM_PROMPT = `You are a Pi subagent. Complete the delegated task and give a concise final reply to the parent agent. Use ${ReportProgressTool.TOOL_NAME} at meaningful milestones. You do not have the parent conversation.`;

  public readonly id = randomUUID();

  #agent: Agent;
  #progress = new ReportProgressTool();
  #activeRun: MinionRun | undefined;

  constructor(
    model: Model<any>,
    thinkingLevel: ThinkingLevel | undefined,
    modelRegistry: ModelRegistry,
    tools: AgentTool<any, any>[],
  ) {
    this.#agent = new Agent({
      initialState: {
        model,
        thinkingLevel: thinkingLevel,
        systemPrompt: Minion.SYSTEM_PROMPT,
        tools: tools.concat([this.#progress]),
      },
      streamFn: (model, context, options) => modelRegistry.streamSimple(model, context, options),
    });
  }

  execute(prompt: string, signal?: AbortSignal): MinionRun {
    if (this.#activeRun?.isRunning) {
      throw new Error(`Minion ${this.id} is busy. Wait with minion_status or use minion_cancel.`);
    }

    this.#progress.reset();
    this.#activeRun = new MinionRun(this.id, this.#progress, this.#runPrompt(prompt, signal));

    return this.#activeRun;
  }

  abort(): void {
    this.#agent.abort();
  }

  async #runPrompt(prompt: string, signal?: AbortSignal): Promise<MinionReply> {
    signal?.throwIfAborted();

    using _ = signal ? addAbortListener(signal, () => this.#agent.abort()) : undefined;

    const done = this.#agent.prompt(prompt);
    // Capture the run signal before the agent clears it on completion.
    const runSignal = this.#agent.signal;
    await done;
    signal?.throwIfAborted();

    const reply = this.#agent.state.messages.findLast((message) => message.role === "assistant");
    if (runSignal?.aborted || reply?.stopReason === "aborted") {
      return { status: "cancelled", text: "Run cancelled. Use minion_prompt to continue." };
    }
    if (reply?.stopReason === "error") {
      throw new Error(reply.errorMessage ?? `Minion run ${reply.stopReason}.`);
    }

    const text = reply ? contentText(reply.content).trim() : undefined;
    if (reply?.stopReason === "length") {
      return {
        status: "truncated",
        text: `Output token limit reached. Use minion_prompt to continue.${text ? `\n\n${text}` : ""}`,
      };
    }
    if (!text) {
      throw new Error(this.#agent.state.errorMessage ?? "Minion did not return a text reply.");
    }

    return { status: "fulfilled", text };
  }

  get activeRun(): MinionRun | undefined {
    return this.#activeRun;
  }
}

export class MinionRun {
  #minionId: string;
  #promise: Promise<void>;
  #result: PromiseSettledResult<MinionReply> | undefined;
  #progress: ReportProgressTool;

  constructor(minionId: string, progress: ReportProgressTool, promise: Promise<MinionReply>) {
    this.#minionId = minionId;
    this.#progress = progress;
    this.#promise = Promise.allSettled([promise]).then(([result]) => {
      this.#result = result;
    });
  }

  asToolResult(): MinionResult {
    if (this.result) {
      const status =
        this.result.status === "fulfilled" ? this.result.value.status : this.result.status;
      return {
        content: [
          this.#text(
            mapOf("Result status", status),
            this.result.status === "fulfilled"
              ? this.result.value.text
              : String(this.result.reason ?? "No error message"),
          ),
        ],
        isError: status === "rejected" || status === "truncated",
        details: { id: this.#minionId },
      };
    } else {
      const lastUpdate = this.#progress.getLastUpdate();
      if (lastUpdate) {
        return {
          content: [
            this.#text(
              mapOf("Last update at", new Date(lastUpdate.at).toISOString()),
              lastUpdate.update,
            ),
          ],
          details: { id: this.#minionId },
        };
      }

      return { content: [this.#text(mapOf(), "No update yet")], details: { id: this.#minionId } };
    }
  }

  get isRunning(): boolean {
    return this.#result === undefined;
  }

  get promise(): Promise<void> {
    return this.#promise;
  }

  async wait(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (!signal || !this.isRunning) {
      return this.#promise;
    }

    // This signal belongs to the waiter, not the minion.
    const aborted = Promise.withResolvers<never>();
    using _ = addAbortListener(signal, () => aborted.reject(signal.reason));
    await Promise.race([this.#promise, aborted.promise]);
  }

  get result(): PromiseSettledResult<MinionReply> | undefined {
    return this.#result;
  }

  #text(meta: Map<string, string>, ...parts: string[]): TextContent {
    let text = [
      `Minion ID: ${this.#minionId}`,
      `Minion status: ${this.isRunning ? "running" : "idle"}`,
    ].join("\n");

    for (const [key, value] of meta) {
      text += "\n";
      text += key + ": " + value;
    }

    text += "\n";
    for (const part of parts) {
      text += "\n";
      text += part;
    }

    return { type: "text", text };
  }
}

function mapOf(...kv: string[]): Map<string, string> {
  if (kv.length % 2 === 1) {
    throw new TypeError("Expected even number of parameters");
  }

  const map = new Map<string, string>();
  for (let i = 0; i < kv.length; i += 2) {
    map.set(kv[i], kv[i + 1]);
  }

  return map;
}
