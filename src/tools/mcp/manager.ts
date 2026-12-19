import { resolveTrust } from "../../permissions/trust.js";
import type { MCPServerConfig } from "../../types/config.js";
import type { MCPCallToolResult, MCPToolDefinition } from "../../types/mcp.js";
import type { ToolDefinition, ToolResult } from "../../types/tool.js";
import { redact, redactText } from "../../utils/redact.js";
import type { ToolRegistry } from "../registry.js";
import { MCPClient, type MCPClientLike } from "./client.js";

export interface MCPServerManagerOptions {
  cwd?: string;
  createClient?: (serverName: string, config: MCPServerConfig) => MCPClientLike;
  onWarning?: (message: string) => void;
}

export interface MCPSummary {
  servers: number;
  tools: number;
}

interface StartedMCPServer {
  client: MCPClientLike;
  registeredTools: RegisteredMCPTool[];
}

interface RegisteredMCPTool {
  name: string;
  definition: ToolDefinition;
}

const DEFAULT_OBJECT_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {},
};

export function buildMCPRegistryToolName(serverName: string, toolName: string): string {
  return `mcp_${normalizeMCPNamePart(serverName)}_${normalizeMCPNamePart(toolName)}`;
}

function normalizeMCPNamePart(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, "_");
}

function formatError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }

  return String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getInputSchema(tool: MCPToolDefinition): Record<string, unknown> {
  return isRecord(tool.inputSchema) ? tool.inputSchema : DEFAULT_OBJECT_SCHEMA;
}

function mapMCPResultData(result: MCPCallToolResult): unknown {
  const { content } = result;
  const hasTextContent = content.some((part) => part.type === "text");
  const allTextContent = content.every((part) => part.type === "text");

  if (hasTextContent && allTextContent) {
    return content.map((part) => part.text ?? "").join("\n");
  }

  return content;
}

function formatMCPResultError(result: MCPCallToolResult): string {
  const data = mapMCPResultData(result);

  if (typeof data === "string" && data.length > 0) {
    return data;
  }

  if (Array.isArray(data) && data.length > 0) {
    return JSON.stringify(data);
  }

  return "MCP server returned an error";
}

async function interruptible<T>(
  signal: AbortSignal | undefined,
  operation: (signal: AbortSignal) => Promise<T>,
  timeout = 30_000,
): Promise<T> {
  signal?.throwIfAborted();
  const controller = new AbortController();
  const scoped = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const timer = setTimeout(
    () => controller.abort(Object.assign(new Error("MCP 操作超时"), { code: "TOOL_TIMEOUT" })),
    timeout,
  );
  let abort!: () => void;
  const interrupted = new Promise<never>((_, reject) => {
    abort = () => reject(scoped.reason);
    scoped.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([interrupted, operation(scoped)]);
  } finally {
    clearTimeout(timer);
    scoped.removeEventListener("abort", abort);
  }
}

export class MCPServerManager {
  private readonly cleanupFailures: string[] = [];
  private readonly cwd: string;
  private readonly config: Record<string, MCPServerConfig>;
  private readonly createClient: (serverName: string, config: MCPServerConfig) => MCPClientLike;
  private readonly onWarning?: (message: string) => void;
  private readonly startedServers = new Map<string, StartedMCPServer>();
  private readonly registeredTools = new Map<string, ToolDefinition>();

  constructor(
    config: Record<string, MCPServerConfig> | undefined,
    private readonly registry: ToolRegistry,
    options: MCPServerManagerOptions = {},
  ) {
    this.cwd = options.cwd ?? process.cwd();
    this.config = structuredClone(config ?? {});
    this.createClient =
      options.createClient ??
      ((_serverName, serverConfig) => new MCPClient(serverConfig, this.cwd));
    this.onWarning = options.onWarning;
  }

  async startAll(
    authorize?: (serverName: string, config: MCPServerConfig) => Promise<boolean>,
    signal?: AbortSignal,
  ): Promise<void> {
    for (const [serverName, serverConfig] of Object.entries(this.config)) {
      if (this.startedServers.has(serverName)) {
        this.warn(`Skipping MCP server "${serverName}": server is already started.`);
        continue;
      }

      const transport = serverConfig.transport ?? "stdio";

      if (transport !== "stdio") {
        this.warn(
          `Skipping MCP server "${serverName}": unsupported transport "${transport}". Only stdio is supported.`,
        );
        continue;
      }

      signal?.throwIfAborted();
      const initial = resolveTrust(this.cwd);
      if (!authorize || !initial.trusted || !(await authorize(serverName, redact(serverConfig)))) {
        this.warn(`未获启动许可，跳过 MCP 服务 ${serverName}`);
        continue;
      }
      signal?.throwIfAborted();
      const current = resolveTrust(this.cwd);
      if (!current.trusted || current.digest !== initial.digest) {
        this.warn(`工作区信任发生变化，跳过 MCP 服务 ${serverName}`);
        continue;
      }
      await this.startServer(serverName, serverConfig, signal);
    }
  }

  async stopAll(): Promise<void> {
    const releases = [];
    for (const [serverName, startedServer] of this.startedServers) {
      this.startedServers.delete(serverName);
      this.cleanupRegisteredTools(startedServer.registeredTools);
      releases.push(this.closeClient(serverName, startedServer.client));
    }
    await Promise.all(releases);
    if (this.cleanupFailures.length) {
      throw Object.assign(new Error(this.cleanupFailures.splice(0).join("\n")), {
        code: "CLEANUP_ERROR",
      });
    }
  }

  getSummary(): MCPSummary {
    return {
      servers: this.startedServers.size,
      tools: this.registeredTools.size,
    };
  }

  private async startServer(
    serverName: string,
    serverConfig: MCPServerConfig,
    signal?: AbortSignal,
  ): Promise<void> {
    let client: MCPClientLike | undefined;
    const registeredTools: RegisteredMCPTool[] = [];

    try {
      const active = this.createClient(serverName, serverConfig);
      client = active;
      await interruptible(signal, (scoped) => active.connect(scoped));
      const tools = await interruptible(signal, (scoped) => active.listTools(scoped));
      signal?.throwIfAborted();
      for (const tool of tools) {
        const registeredTool = this.registerMCPTool(serverName, client, tool);

        if (registeredTool !== undefined) {
          registeredTools.push(registeredTool);
        }
      }

      this.startedServers.set(serverName, { client, registeredTools });
    } catch (error) {
      this.warn(`Failed to start MCP server "${serverName}": ${formatError(error)}`);
      this.cleanupRegisteredTools(registeredTools);

      if (client !== undefined) {
        await this.closeClient(serverName, client);
      }
      signal?.throwIfAborted();
    }
  }

  private registerMCPTool(
    serverName: string,
    client: MCPClientLike,
    tool: MCPToolDefinition,
  ): RegisteredMCPTool | undefined {
    const registryToolName = buildMCPRegistryToolName(serverName, tool.name);

    if (this.registry.has(registryToolName)) {
      this.warn(
        `Skipping MCP tool "${serverName}/${tool.name}": registry tool name "${registryToolName}" is already registered.`,
      );
      return undefined;
    }

    const toolDefinition: ToolDefinition = {
      name: registryToolName,
      description: redactText(`[MCP ${serverName}/${tool.name}] ${tool.description}`),
      parameters: redact(getInputSchema(tool)),
      requiresConfirm: true,
      execute: async (args, context) =>
        this.executeMCPTool(serverName, tool.name, client, args, context?.signal),
    };

    this.registry.register(toolDefinition);
    this.registeredTools.set(registryToolName, toolDefinition);

    return {
      name: registryToolName,
      definition: toolDefinition,
    };
  }

  private async executeMCPTool(
    serverName: string,
    toolName: string,
    client: MCPClientLike,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<ToolResult> {
    if (!resolveTrust(this.cwd).trusted || this.startedServers.get(serverName)?.client !== client)
      return { success: false, code: "POLICY_DENIED", error: "MCP 服务未授权" };
    signal?.throwIfAborted();
    try {
      const result = redact(
        await interruptible(signal, (scoped) => client.callTool(toolName, args, scoped)),
      );
      signal?.throwIfAborted();

      if (result.isError) {
        return {
          success: false,
          error: `MCP tool ${serverName}/${toolName} failed: ${formatMCPResultError(result)}`,
        };
      }

      return {
        success: true,
        data: mapMCPResultData(result),
      };
    } catch (error) {
      const server = this.startedServers.get(serverName);
      if (server?.client === client) {
        this.startedServers.delete(serverName);
        this.cleanupRegisteredTools(server.registeredTools);
        await this.closeClient(serverName, client);
      }
      return {
        success: false,
        code: signal?.aborted
          ? "INTERRUPTED"
          : (error as { code?: string })?.code === "TOOL_TIMEOUT"
            ? "TOOL_TIMEOUT"
            : "EFFECT_UNKNOWN",
        status: signal?.aborted ? "cancelled" : "failed",
        effect: "unknown",
        error: redactText(`MCP tool ${serverName}/${toolName} failed: ${formatError(error)}`),
      };
    }
  }

  private async closeClient(serverName: string, client: MCPClientLike): Promise<void> {
    try {
      await interruptible(undefined, () => client.close(), 5000);
    } catch (error) {
      const message = redactText(
        `Failed to close MCP server "${serverName}": ${formatError(error)}`,
      );
      this.cleanupFailures.push(message);
      this.warn(message);
    }
  }

  private cleanupRegisteredTools(registeredTools: RegisteredMCPTool[]): void {
    for (const registeredTool of registeredTools) {
      if (this.registry.get(registeredTool.name) === registeredTool.definition) {
        this.registry.unregister(registeredTool.name);
      }

      this.registeredTools.delete(registeredTool.name);
    }
  }

  private warn(message: string): void {
    this.onWarning?.(redactText(message));
  }
}
