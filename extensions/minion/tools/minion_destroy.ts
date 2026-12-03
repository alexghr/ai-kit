import type { AgentToolParams } from "@earendil-works/pi-agent-core";
import type { AgentToolResult, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { MinionRegistry } from "../minion_registry";

const parameters = Type.Object({
  id: Type.String({ description: "The minion ID to destroy." }),
});

export class MinionDestroyTool implements ToolDefinition<typeof parameters> {
  public static readonly TOOL_NAME = "minion_destroy";

  public readonly exposure = "model-only";
  public readonly name = MinionDestroyTool.TOOL_NAME;
  public readonly label = "Shutdown minion";
  public readonly description =
    "Stops a minion. If it's running, its run is aborted. The session is disposed and the in-progress agent status is lost. Use minion_cancel to cancel a running prompt without destroying the minion.";
  public readonly parameters = parameters;

  #minions: MinionRegistry;

  public constructor(minions: MinionRegistry) {
    this.#minions = minions;
  }

  async execute(
    _toolCallId: string,
    { id }: AgentToolParams<typeof parameters>,
    signal?: AbortSignal,
  ): Promise<AgentToolResult<{ id: string }>> {
    signal?.throwIfAborted();
    await this.#minions.destroyMinion(id);
    return {
      content: [{ type: "text", text: `Minion ID ${id} has been destroyed.` }],
      details: { id },
    };
  }
}
