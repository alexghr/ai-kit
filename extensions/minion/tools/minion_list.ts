import type { AgentToolParams } from "@earendil-works/pi-agent-core";
import type { AgentToolResult, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { MinionRegistry } from "../minion_registry";

const PROMPT_PREVIEW_LENGTH = 100;

const parameters = Type.Object({});

export class MinionListTool implements ToolDefinition<typeof parameters> {
  public static readonly TOOL_NAME = "minion_list";

  public readonly exposure = "model-only";
  public readonly name = MinionListTool.TOOL_NAME;
  public readonly label = "List minions";
  public readonly description =
    "List the active minions with their ID, status, and the start of their last prompt.";
  public readonly parameters = parameters;

  #minions: MinionRegistry;

  public constructor(minions: MinionRegistry) {
    this.#minions = minions;
  }

  async execute(
    _toolCallId: string,
    _args: AgentToolParams<typeof parameters>,
    signal?: AbortSignal,
  ): Promise<AgentToolResult<{ count: number }>> {
    signal?.throwIfAborted();

    const minions = this.#minions.list();
    const text =
      minions.length === 0
        ? "No active minions."
        : minions
            .map((minion) =>
              [
                `Minion ID: ${minion.id}`,
                `Minion status: ${minion.status}`,
                `Last prompt: ${summarize(minion.lastPrompt)}`,
              ].join("\n"),
            )
            .join("\n\n");

    return { content: [{ type: "text", text }], details: { count: minions.length } };
  }
}

function summarize(prompt: string | undefined): string {
  if (!prompt) {
    return "(none)";
  }

  const oneLine = prompt.replace(/\s+/g, " ").trim();
  return oneLine.length > PROMPT_PREVIEW_LENGTH
    ? `${oneLine.slice(0, PROMPT_PREVIEW_LENGTH)}...`
    : oneLine;
}
