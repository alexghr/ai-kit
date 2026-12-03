import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { fileURLToPath } from "node:url";
import { MinionRegistry } from "./minion_registry";
import { AgentSessionFactory } from "./session";
import { MinionCancelTool } from "./tools/minion_cancel";
import { MinionPromptTool } from "./tools/minion_prompt";
import { MinionSpawnTool } from "./tools/minion_spawn";
import { MinionStatusTool } from "./tools/minion_status";
import { MinionDestroyTool } from "./tools/minion_destroy";
import { MinionListTool } from "./tools/minion_list";

export default function (pi: ExtensionAPI) {
  const minions = new MinionRegistry(new AgentSessionFactory(fileURLToPath(import.meta.url)));

  pi.on("session_shutdown", () => minions.dispose());

  pi.registerTool(new MinionSpawnTool(minions));
  pi.registerTool(new MinionPromptTool(minions));
  pi.registerTool(new MinionStatusTool(minions));
  pi.registerTool(new MinionCancelTool(minions));
  pi.registerTool(new MinionDestroyTool(minions));
  pi.registerTool(new MinionListTool(minions));
}
