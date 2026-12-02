import type { AgentToolParams } from "@earendil-works/pi-agent-core";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Minion } from "../minion";

const parameters = Type.Object({
  id: Type.String({ description: "The minion ID to cancel." }),
});

export class MinionCancelTool implements ToolDefinition<typeof parameters> {
  public static readonly TOOL_NAME = "minion_cancel";

  public readonly exposure = "model-only";
  public readonly name = MinionCancelTool.TOOL_NAME;
  public readonly label = "Cancel minion run";
  public readonly description =
    "Stop the current run and wait for it to settle. Keeps the conversation for minion_prompt. If already finished, returns its existing result.";
  public readonly parameters = parameters;

  #minionRegistry: Map<string, Minion>;

  public constructor(minionRegistry: Map<string, Minion>) {
    this.#minionRegistry = minionRegistry;
  }

  async execute(
    _toolCallId: string,
    { id }: AgentToolParams<typeof parameters>,
    signal?: AbortSignal,
  ) {
    signal?.throwIfAborted();
    const minion = this.#minionRegistry.get(id);
    if (!minion) {
      throw new Error(`Minion ${id} not found`);
    }
    const run = minion.activeRun;
    if (!run) {
      throw new Error(`Minion ${id} has not run yet.`);
    }

    minion.abort();
    await run.wait(signal);
    return run.asToolResult();
  }
}
