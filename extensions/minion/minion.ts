import { type AgentToolResult } from "@earendil-works/pi-agent-core";
import { contentText, type AssistantMessage, TextContent } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import { ReportProgressTool } from "./agent_tools/minion_report_progress";
import {
  disposeAgentSession,
  type CreateMinionSessionOptions,
  type MinionSessionFactory,
} from "./session";

type MinionReply = { status: "fulfilled" | "cancelled" | "truncated"; text: string };
type MinionResult = AgentToolResult<{ id: string }>;
export type CreateMinionOptions = Omit<CreateMinionSessionOptions, "progress">;

export class Minion {
  public readonly id = randomUUID();

  #session: AgentSession;
  #progress: ReportProgressTool;
  #activeRun: MinionRun | undefined;
  #abortRequested = false;
  #lastAssistantMessage: AssistantMessage | undefined;
  #lastPrompt: string | undefined;
  #disposePromise: Promise<void> | undefined;

  private constructor(session: AgentSession, progress: ReportProgressTool) {
    this.#session = session;
    this.#progress = progress;
    session.subscribe((event) => {
      if (event.type === "message_end" && event.message.role === "assistant") {
        this.#lastAssistantMessage = event.message;
      }
    });
  }

  static async create(
    sessionFactory: MinionSessionFactory,
    options: CreateMinionOptions,
  ): Promise<Minion> {
    const progress = new ReportProgressTool();
    const session = await sessionFactory.create({ ...options, progress });
    return new Minion(session, progress);
  }

  execute(prompt: string, signal?: AbortSignal): MinionRun {
    if (this.#activeRun?.isRunning) {
      throw new Error(`Minion ${this.id} is busy. Wait with minion_status or use minion_cancel.`);
    }

    this.#progress.reset();
    this.#abortRequested = false;
    this.#lastPrompt = prompt;
    this.#activeRun = new MinionRun(this.id, this.#progress, this.#runPrompt(prompt, signal));

    return this.#activeRun;
  }

  abort(): void {
    this.#abortRequested = true;
    void this.#session.abort().catch(() => undefined);
  }

  dispose(): Promise<void> {
    this.#activeRun?.markDestroyed();
    return (this.#disposePromise ??= disposeAgentSession(
      this.#session,
      this.#session.modelRuntime,
    ));
  }

  async #runPrompt(prompt: string, signal?: AbortSignal): Promise<MinionReply> {
    signal?.throwIfAborted();

    using _ = signal ? addAbortListener(signal, () => this.abort()) : undefined;

    this.#lastAssistantMessage = undefined;
    await this.#session.prompt(prompt, {
      expandPromptTemplates: false,
      source: "extension",
    });
    signal?.throwIfAborted();

    const reply = this.#lastAssistantMessage as AssistantMessage | undefined;
    if (this.#abortRequested || reply?.stopReason === "aborted") {
      if (this.#disposePromise) {
        return { status: "cancelled", text: "Run cancelled. Minion has been destroyed." };
      } else {
        return { status: "cancelled", text: "Run cancelled. Use minion_prompt to continue." };
      }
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
      throw new Error("Minion did not return a text reply.");
    }

    return { status: "fulfilled", text };
  }

  get activeRun(): MinionRun | undefined {
    return this.#activeRun;
  }

  get status(): string {
    return this.#activeRun?.status ?? "idle";
  }

  get lastPrompt(): string | undefined {
    return this.#lastPrompt;
  }
}

export class MinionRun {
  #minionId: string;
  #promise: Promise<void>;
  #result: PromiseSettledResult<MinionReply> | undefined;
  #progress: ReportProgressTool;
  #destroyed = false;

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

  markDestroyed(): void {
    this.#destroyed = true;
  }

  get status(): string {
    if (this.#destroyed) {
      return "destroyed";
    }
    return this.isRunning ? "running" : "idle";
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
    let text = [`Minion ID: ${this.#minionId}`, `Minion status: ${this.status}`].join("\n");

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
