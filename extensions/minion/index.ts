import {
    type ExtensionAPI
} from "@earendil-works/pi-coding-agent";
import { Minion } from "./minion";
import { MinionCancelTool } from "./tools/minion_cancel";
import { MinionPromptTool } from "./tools/minion_prompt";
import { MinionSpawnTool } from "./tools/minion_spawn";
import { MinionStatusTool } from "./tools/minion_status";

export default function (pi: ExtensionAPI) {
  const minions = new Map<string, Minion>();

  pi.on("session_shutdown", () => {
    for (const minion of minions.values()) {
      minion.abort();
    }
    minions.clear();
  });

  pi.registerTool(new MinionSpawnTool(minions));
  pi.registerTool(new MinionPromptTool(minions));
  pi.registerTool(new MinionStatusTool(minions));
  pi.registerTool(new MinionCancelTool(minions));
}
