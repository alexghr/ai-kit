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
  prompt: Type.String({ description: "Task instructions for the minion." }),
  background: Type.Optional(
    Type.Boolean({
      description: "Return the minion ID immediately instead of waiting for the final reply.",
      default: false,
    }),
  ),
});

export class MinionPromptTool implements ToolDefinition<typeof parameters> {
  public static readonly TOOL_NAME = "minion_prompt";

  public readonly exposure = "model-only";
  public readonly name = MinionPromptTool.TOOL_NAME;
  public readonly label = "Prompt minion";
  public readonly description =
    "Send another prompt to an existing minion.";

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

    const run = minion.execute(args.prompt, args.background ? undefined : signal);
    if (!args.background) {
      await run.promise;
    }
    return run.asToolResult();
  }
}

