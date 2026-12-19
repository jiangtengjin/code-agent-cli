/**
 * 配置解析器
 *
 * 负责按优先级合并多来源配置：
 *   CLI 参数 > 环境变量 > 项目配置 > 用户全局配置
 *
 * 优先级高的配置项会覆盖优先级低的同名配置项。
 */

import { modelEndpoint, resolveCredential, sameTarget } from "../llm/endpoint.js";
import { resolveTrust, trustWorkspace } from "../permissions/trust.js";
import { WorkspaceFS, protectStore } from "../sandbox/workspace.js";
import type {
  AgentsConfig,
  Config,
  LLMConfig,
  MCPServerConfig,
  SessionsConfig,
} from "../types/config.js";
import type { ChatMode } from "../types/mode.js";
import {
  getDefaultSessionsStorePath,
  getGlobalConfigPath,
  loadConfigFile,
  parseConfig,
} from "./manager.js";
import { validateConfig } from "./schema.js";

/** CLI 命令行选项 */
export interface CLIOptions {
  prompt?: string;
  trustWorkspace?: string;
  verify?: string;
  continue?: boolean;
  plainUi?: boolean;
  noAltScreen?: boolean;
  mode?: ChatMode;
  model?: string;
  yolo?: boolean;
  debug?: boolean;
}

const CHAT_MODES: ChatMode[] = ["normal", "auto", "plan", "edit"];

function parseChatMode(value: string | undefined): ChatMode | undefined {
  if (!value) return undefined;
  return CHAT_MODES.includes(value as ChatMode) ? (value as ChatMode) : undefined;
}

/** 从环境变量 CODE_AGENT_* 加载配置 */
function loadEnvConfig(): Partial<Config> {
  const config: Partial<Config> = {};

  const apiKey = process.env.CODE_AGENT_API_KEY;
  const modelName = process.env.CODE_AGENT_MODEL;
  const provider = process.env.CODE_AGENT_PROVIDER;
  const baseUrl = process.env.CODE_AGENT_BASE_URL;
  const mode = process.env.CODE_AGENT_MODE;

  if (apiKey || modelName || provider || baseUrl) {
    config.model = {} as LLMConfig;
    if (apiKey) config.model.apiKey = apiKey;
    if (modelName) config.model.model = modelName;
    if (provider) config.model.provider = provider;
    if (baseUrl) config.model.baseUrl = baseUrl;
  }

  config.mode = parseChatMode(mode);

  return config;
}

/** 深度合并配置对象，后层覆盖前层同名属性 */
export function deepMerge(base: Config, ...sources: Partial<Config>[]): Config {
  const result = { ...base };
  for (const source of sources) {
    if (!source) continue;
    for (const key of Object.keys(source) as (keyof Config)[]) {
      const value = source[key];
      if (value === undefined) continue;

      // 对 model/models/mcpServers 等嵌套对象做浅合并而非完全替换
      if (key === "model" && typeof value === "object" && result.model) {
        const old = result.model;
        const next = value as LLMConfig;
        result.model = { ...old, ...next };
        if (next.provider && next.provider !== old.provider && !next.baseUrl)
          result.model.baseUrl = undefined;
        if (!next.apiKey && !sameTarget(old, result.model)) result.model.apiKey = undefined;
      } else if (key === "model") {
        result.model = value as LLMConfig;
      } else if (key === "models" && typeof value === "object" && result.models) {
        result.models = {
          ...result.models,
          ...(value as Record<string, LLMConfig>),
        };
      } else if (key === "mcpServers" && typeof value === "object" && result.mcpServers) {
        result.mcpServers = {
          ...result.mcpServers,
          ...(value as Record<string, MCPServerConfig>),
        };
      } else if (key === "sessions" && typeof value === "object" && result.sessions) {
        result.sessions = {
          ...result.sessions,
          ...(value as SessionsConfig),
        };
      } else if (key === "agents" && typeof value === "object" && result.agents) {
        result.agents = {
          ...result.agents,
          ...(value as AgentsConfig),
        };
      } else {
        (result as Record<string, unknown>)[key] = value;
      }
    }
  }
  return result;
}

function applySessionDefaults(config: Config): Config {
  return {
    ...config,
    sessions: {
      enabled: true,
      storePath: getDefaultSessionsStorePath(),
      defaultScope: "workspace",
      includePromptSessions: false,
      ...(config.sessions ?? {}),
    },
  };
}

function trustedLayer(project: Config, user: Config): Config {
  // A project may fine-tune an existing target, never select the source of credentials,
  // change the destination or introduce an alias with its own route.
  function modelOverride(next?: LLMConfig, prev?: LLMConfig) {
    if (!next || !prev || !sameTarget(prev, { ...prev, ...next })) return;
    const allowed = { ...prev };
    for (const key of ["model", "temperature", "maxTokens"] as const) {
      if (next[key] !== undefined) Object.assign(allowed, { [key]: next[key] });
    }
    return allowed;
  }
  const models: Record<string, LLMConfig> = {};
  for (const [key, model] of Object.entries(project.models ?? {})) {
    const next = modelOverride(model, user.models?.[key]);
    if (next) models[key] = next;
  }
  const mcpServers: Record<string, MCPServerConfig> = {};
  for (const [key, server] of Object.entries(project.mcpServers ?? {})) {
    if (!server.env && !server.url && (!server.transport || server.transport === "stdio"))
      mcpServers[key] = server;
  }
  return {
    model: modelOverride(project.model, user.model),
    models,
    mcpServers,
    mode: project.mode,
    systemPrompt: project.systemPrompt,
    agents: project.agents?.enabled === false ? { enabled: false } : undefined,
  };
}

// 仅记录当前进程解析过的配置。重读时绝不重放 --trust-workspace。
const sources = new WeakMap<Config, { digest: string; options: CLIOptions; cwd: string }>();
export async function refreshWorkspaceConfig(config: Config): Promise<boolean> {
  const source = sources.get(config);
  if (!source) return false;
  if (process.cwd() !== source.cwd) throw new Error("启动工作目录已变化，请重启会话");
  const trust = resolveTrust(source.cwd);
  if (source.digest === (trust.trusted ? trust.digest : "")) return false;
  const next = await new ConfigResolver().resolve(source.options);
  // 会话存储、当前模式与用户选择不随撤销信任切换。
  for (const key of ["systemPrompt", "mcpServers", "agents", "model", "models"] as const) {
    if (next[key] === undefined) delete config[key];
    else Object.assign(config, { [key]: next[key] });
  }
  source.digest = trust.trusted ? trust.digest : "";
  return true;
}

export class ConfigResolver {
  /** 解析并合并所有来源的配置，返回最终配置 */
  async resolve(cliOptions: CLIOptions): Promise<Config> {
    const cwd = process.cwd();

    const userConfig = loadConfigFile(getGlobalConfigPath());
    // Legacy settings cannot grant authorization, including after project trust.
    userConfig.yolo = undefined;
    const trust =
      cliOptions.trustWorkspace !== undefined
        ? trustWorkspace(cliOptions.trustWorkspace, cwd)
        : resolveTrust(cwd);
    const env = loadEnvConfig();
    let project: Config = {};
    if (trust.trusted && trust.projectPath) {
      const raw = parseConfig(
        new WorkspaceFS(cwd).read(trust.projectPath, "config").toString("utf8"),
      );
      if (!resolveTrust(cwd).trusted) throw new Error("项目配置已变化，请重新确认信任");
      project = trustedLayer(raw, userConfig);
    }
    const merged = applySessionDefaults(
      deepMerge(userConfig, project, env, this.cliOptionsToConfig(cliOptions)),
    );
    validateConfig(merged);
    for (const model of [merged.model, ...Object.values(merged.models ?? {})]) {
      if (!model) continue;
      modelEndpoint(model);
      resolveCredential(model.apiKey);
    }
    if (merged.sessions?.storePath) protectStore(merged.sessions.storePath);
    sources.set(merged, {
      digest: trust.trusted ? trust.digest : "",
      cwd,
      options: { ...cliOptions, trustWorkspace: undefined },
    });
    return merged;
  }

  /** 将 CLI 选项转换为配置对象 */
  private cliOptionsToConfig(options: CLIOptions): Partial<Config> {
    const config: Partial<Config> = {};
    config.mode = options.mode;
    if (options.model) {
      config.model = { model: options.model } as LLMConfig;
    }
    if (options.yolo) config.yolo = true;
    return config;
  }
}
