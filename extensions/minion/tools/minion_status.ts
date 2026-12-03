import {
  AgentToolParams,
  AgentToolResult,
  AgentToolUpdateCallback,
} from "@earendil-works/pi-agent-core";
import { ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { MinionRegistry } from "../minion_registry";

const parameters = Type.Object({
  id: Type.String({ description: "The minion ID to check." }),
  wait: Type.Optional(
    Type.Boolean({
      description: "Wait for this run to finish. Interrupting the wait does not cancel the minion.",
      default: false,
    }),
  ),
});

export class MinionStatusTool implements ToolDefinition<typeof parameters> {
  public static readonly TOOL_NAME = "minion_status";

  public readonly exposure = "model-only";
  public readonly name = MinionStatusTool.TOOL_NAME;
  public readonly label = "Minion status";
  public readonly description =
    "Get the latest progress or final reply. Set wait to true to collect the result without polling.";

  public readonly parameters = parameters;

  #minions: MinionRegistry;

  public constructor(minions: MinionRegistry) {
    this.#minions = minions;
  }

  async execute(
    _toolCallId: string,
    args: AgentToolParams<typeof parameters>,
    signal: AbortSignal | undefined,
    _onUpdate: AgentToolUpdateCallback<{}> | undefined,
    _ctx: ExtensionToolContext,
  ): Promise<AgentToolResult<{}>> {
    signal?.throwIfAborted();

    const minion = this.#minions.get(args.id);
    if (!minion) {
      throw new Error(`Minion ${args.id} not found`);
    }

    const run = minion.activeRun;
    if (run) {
      if (args.wait) {
        await run.wait(signal);
      }
      return run.asToolResult();
    }

    return {
      content: [{ type: "text", text: `Minion ${args.id} has not run yet.` }],
      details: {},
    };
  }
}
