import {
  AgentToolParams,
  AgentToolResult,
  AgentToolUpdateCallback,
} from "@earendil-works/pi-agent-core";
import { Model } from "@earendil-works/pi-ai";
import { ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { MinionRegistry } from "../minion_registry";

const parameters = Type.Object({
  prompt: Type.String({ description: "Initial task instructions for the minion." }),
  model: Type.Optional(
    Type.String({ description: "Model as provider/id; omit to inherit the parent model." }),
  ),
  thinkingLevel: Type.Optional(
    Type.Enum(["off", "low", "medium", "high"], {
      description: "Thinking effort; off if omitted.",
      default: "off",
    }),
  ),
  background: Type.Optional(
    Type.Boolean({
      description: "Return the minion ID immediately instead of waiting for the final reply.",
      default: false,
    }),
  ),
});

export class MinionSpawnTool implements ToolDefinition<typeof parameters> {
  public static readonly TOOL_NAME = "minion_start";

  public readonly exposure = "model-only";
  public readonly name = MinionSpawnTool.TOOL_NAME;
  public readonly label = "Start minion";
  public readonly description =
    "Delegate a self-contained task to an autonomous Pi agent with standard coding tools, configured extensions, and MCP servers. Wait for its final reply, or run it in the background and collect the reply with minion_status. Permission prompts are denied.";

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
    ctx: ExtensionToolContext,
  ): Promise<AgentToolResult<{}>> {
    signal?.throwIfAborted();

    args.thinkingLevel ??= "off";
    args.background ??= false;

    const model = resolveModel(args.model, ctx);
    const minion = await this.#minions.create({
      ctx,
      model,
      thinkingLevel: args.thinkingLevel,
    });

    const run = minion.execute(args.prompt, args.background ? undefined : signal);
    if (!args.background) {
      await run.promise;
    }
    return run.asToolResult();
  }
}

function resolveModel(modelName: string | undefined, ctx: ExtensionToolContext): Model<any> {
  const model =
    modelName === undefined
      ? ctx.model
      : ctx.modelRegistry.getAll().find((m) => `${m.provider}/${m.id}` === modelName);

  if (!model) {
    throw new Error(
      modelName === undefined ? "No active parent model." : `Unknown model: ${modelName}`,
    );
  }

  return model;
}
