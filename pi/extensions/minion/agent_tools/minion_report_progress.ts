import type { AgentTool, AgentToolParams, AgentToolResult } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";

const reportProgressToolParameters = Type.Object({
  update: Type.String({ minLength: 1, maxLength: 500 }),
});

export type ProgressUpdate = {
  update: string;
  at: number;
};

export class ReportProgressTool implements AgentTool<typeof reportProgressToolParameters> {
  public static readonly TOOL_NAME = "minion_report_progress";

  public readonly name = ReportProgressTool.TOOL_NAME;
  public readonly label = "Report progress";
  public readonly description =
    "Record a short checkpoint for the parent: what you finished and what comes next, or what is blocking you. Use at meaningful milestones, not for private reasoning or the final answer.";

  public readonly parameters = reportProgressToolParameters;

  #update: ProgressUpdate | undefined;

  async execute(
    _toolCallId: string,
    { update }: AgentToolParams<typeof reportProgressToolParameters>,
  ): Promise<AgentToolResult<{}>> {
    this.#update = { update, at: Date.now() };
    return { content: [{ type: "text", text: "Progress recorded" }], details: {} };
  }

  getLastUpdate(): ProgressUpdate | undefined {
    return this.#update;
  }

  reset(): void {
    this.#update = undefined;
  }
}
