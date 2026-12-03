import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { ExtensionToolContext, ToolInfo } from "@earendil-works/pi-coding-agent";

const MCP_TOOL_PREFIX = "mcp__";

export function createMcpToolProxies(
  ctx: ExtensionToolContext,
  tools: ToolInfo[],
  readOnly: boolean,
): AgentTool<any>[] {
  const agentTools: AgentTool[] = [];

  for (const tool of tools) {
    if (!tool.name.startsWith(MCP_TOOL_PREFIX)) {
      continue;
    }

    if (readOnly && !tool.annotations?.readOnlyHint) {
      continue;
    }

    agentTools.push({
      name: tool.name,
      label: tool.name,
      description: tool.description,
      parameters: tool.parameters,
      async execute(_toolCallId, params, signal, onUpdate) {
        const { result } = await ctx.executeTool(tool.name, params, { signal, onUpdate });
        return result;
      },
    });
  }

  return agentTools;
}
