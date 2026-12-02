import {
  AgentToolParams,
  AgentToolResult,
  AgentToolUpdateCallback,
} from "@earendil-works/pi-agent-core";
import {
  ExtensionToolContext,
  ToolDefinition
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Minion } from "../minion";

const parameters = Type.Object({
  id: Type.String({ description: "The minion ID to prompt." }),
});

export class MinionStatusTool implements ToolDefinition<typeof parameters> {
  public static readonly TOOL_NAME = "minion_status";

  public readonly exposure = "model-only";
  public readonly name = MinionStatusTool.TOOL_NAME;
  public readonly label = "Minion status";
  public readonly description =
    "Check a minion without waiting. Returns its final reply if finished or its last progress report.";

  public readonly parameters = parameters;

  #minionRegistry: Map<string, Minion>;

  public constructor(minionRegistry: Map<string, Minion>) {
    this.#minionRegistry = minionRegistry;
  }

  async execute(
    _toolCallId: string,
    args: AgentToolParams<typeof parameters>,
    signal: AbortSignal | undefined,
    _onUpdate: AgentToolUpdateCallback<{}> | undefined,
    _ctx: ExtensionToolContext,
  ): Promise<AgentToolResult<{}>> {
    signal?.throwIfAborted();

    const minion = this.#minionRegistry.get(args.id);
    if (!minion) {
      throw new Error(`Minion ${args.id} not found`);
    }

    const run = minion.activeRun;
    if (run) {
      return run.asToolResult();
    }

    return {
      content: [{ type: "text", text: `Minion ${args.id} has not run yet.` }],
      details: {}
    }
  }
}

