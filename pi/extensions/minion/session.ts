import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { type Model } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  createCodemodeExtension,
  createMcpExtension,
  createToolSearchExtension,
  DefaultResourceLoader,
  type ExtensionToolContext,
  getAgentDir,
  type McpExtensionOptions,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession,
} from "@earendil-works/pi-coding-agent";
import { join, resolve } from "node:path";
import type { ReportProgressTool } from "./agent_tools/minion_report_progress";

const MINION_SYSTEM_PROMPT = `You are a Pi subagent. Complete the delegated task autonomously and give a concise final reply to the parent agent. Use minion_report_progress at meaningful milestones. You do not have the parent conversation. Permission prompts are unavailable, so do not wait for human input.`;

export interface CreateMinionSessionOptions {
  ctx: ExtensionToolContext;
  model: Model<any>;
  thinkingLevel: ThinkingLevel;
  progress: ReportProgressTool;
}

export interface MinionSessionFactory {
  create(options: CreateMinionSessionOptions): Promise<AgentSession>;
}

export interface AgentSessionFactoryOptions {
  agentDir?: string;
  modelRuntime?: ModelRuntime;
  additionalExtensionPaths?: string[];
  loadMcpConfig?: McpExtensionOptions["loadConfig"];
}

export class AgentSessionFactory implements MinionSessionFactory {
  #extensionPath: string;
  #agentDir: string | undefined;
  #additionalExtensionPaths: string[];
  #loadMcpConfig: McpExtensionOptions["loadConfig"];
  #providedModelRuntime: ModelRuntime | undefined;
  #modelRuntime: Promise<ModelRuntime> | undefined;

  constructor(extensionPath: string, options: AgentSessionFactoryOptions = {}) {
    this.#extensionPath = resolve(extensionPath);
    this.#agentDir = options.agentDir;
    this.#additionalExtensionPaths = options.additionalExtensionPaths ?? [];
    this.#loadMcpConfig = options.loadMcpConfig;
    this.#providedModelRuntime = options.modelRuntime;
  }

  async create({
    ctx,
    model,
    thinkingLevel,
    progress,
  }: CreateMinionSessionOptions): Promise<AgentSession> {
    const cwd = ctx.cwd;
    const agentDir = this.#agentDir ?? getAgentDir();
    const settingsManager = SettingsManager.create(cwd, agentDir);
    const resourceLoader = new DefaultResourceLoader({
      cwd,
      agentDir,
      settingsManager,
      additionalExtensionPaths: this.#additionalExtensionPaths,
      appendSystemPromptOverride: (base) => [...base, MINION_SYSTEM_PROMPT],
      extensionFactories: [
        {
          name: "codemode",
          factory: createCodemodeExtension(),
          replaceable: true,
        },
        {
          name: "tool_search",
          factory: createToolSearchExtension(),
          replaceable: true,
        },
        {
          name: "mcp",
          factory: createMcpExtension({
            logPath: join(agentDir, "mcp.log"),
            loadConfig: this.#loadMcpConfig,
          }),
          replaceable: true,
        },
        {
          name: "minion",
          hidden: true,
          factory: (pi) => pi.registerTool(progress),
        },
      ],
      // avoid minions starting other minions
      extensionsOverride: (base) => ({
        ...base,
        extensions: base.extensions.filter(
          (extension) =>
            resolve(extension.path) !== this.#extensionPath &&
            resolve(extension.resolvedPath) !== this.#extensionPath,
        ),
      }),
    });
    await resourceLoader.reload();

    const modelRuntime = await this.#getModelRuntime(ctx, model);
    const { session } = await createAgentSession({
      cwd,
      agentDir,
      model,
      thinkingLevel,
      modelRuntime,
      settingsManager,
      resourceLoader,
      sessionManager: SessionManager.inMemory(cwd),
    });

    try {
      // No UI is bound: confirmation-based permission hooks deny by default.
      await session.bindExtensions({ mode: "print" });
      return session;
    } catch (error) {
      await disposeAgentSession(session, modelRuntime);
      throw error;
    }
  }

  async #getModelRuntime(context: ExtensionToolContext, model: Model<any>): Promise<ModelRuntime> {
    const agentDir = this.#agentDir ?? getAgentDir();
    const runtime =
      this.#providedModelRuntime ??
      (await (this.#modelRuntime ??= ModelRuntime.create({
        authPath: join(agentDir, "auth.json"),
        modelsPath: join(agentDir, "models.json"),
      })));

    // Preserve providers registered by parent extensions, including custom streaming providers.
    const provider = context.modelRegistry.getProvider(model.provider);
    if (provider && runtime.getProvider(model.provider) !== provider) {
      runtime.registerNativeProvider(provider);
      await runtime.refresh({ allowNetwork: false, providers: [model.provider] });
    }

    return runtime;
  }
}

export async function disposeAgentSession(
  session: AgentSession,
  modelRuntime: ModelRuntime,
): Promise<void> {
  await session.abort();
  try {
    // AgentSession.dispose() invalidates extensions but does not emit their shutdown hooks.
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  } finally {
    session.dispose();
    await modelRuntime.settleCredentialWrites();
  }
}
