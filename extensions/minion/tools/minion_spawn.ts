import {
  AgentTool,
  AgentToolParams,
  AgentToolResult,
  AgentToolUpdateCallback,
} from "@earendil-works/pi-agent-core";
import { Model } from "@earendil-works/pi-ai";
import {
  createCodingTools,
  createReadOnlyTools,
  ExtensionAPI,
  ExtensionToolContext,
  ToolDefinition,
  ToolInfo,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Minion } from "../minion";
import { createMcpToolProxies } from "../session_tools";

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
  readOnly: Type.Optional(
    Type.Boolean({
      description:
        "Whether to leave out file-writing tools (bash/edit/write) and MCP tools not annotated read-only. True if omitted.",
      default: true,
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
    "Delegate a self-contained task to a Pi agent. It gets the parent session's MCP tools, limited to read-only ones unless readOnly is false. Wait for its final reply, or run it in the background and collect the reply with minion_status.";

  public readonly parameters = parameters;

  #minionRegistry: Map<string, Minion>;
  #pi: ExtensionAPI;

  public constructor(pi: ExtensionAPI, minionRegistry: Map<string, Minion>) {
    this.#minionRegistry = minionRegistry;
    this.#pi = pi;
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
    args.readOnly ??= true;
    args.background ??= false;

    const tools = [
      ...(args.readOnly ? createReadOnlyTools(ctx.cwd) : createCodingTools(ctx.cwd)),
      // need to call getAllTools at execution time, not load (e.g. in index.ts)
      ...createMcpToolProxies(ctx, this.#pi.getAllTools(), args.readOnly),
    ];

    const model = resolveModel(args.model, ctx);
    const minion = new Minion(model, args.thinkingLevel, ctx.modelRegistry, tools);
    this.#minionRegistry.set(minion.id, minion);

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
