import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { prepareSandbox, quoteNodeArgument, sandboxUnavailable } from "../../sandbox/process.js";
import type { MCPServerConfig } from "../../types/config.js";
import type { MCPCallToolResult, MCPToolDefinition } from "../../types/mcp.js";

export interface MCPClientLike {
  connect(signal?: AbortSignal): Promise<void>;
  listTools(signal?: AbortSignal): Promise<MCPToolDefinition[]>;
  callTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<MCPCallToolResult>;
  close(): Promise<void>;
}

export class MCPClient implements MCPClientLike {
  private readonly client: Client;
  private readonly transport: StdioClientTransport;
  private readonly job: ReturnType<typeof prepareSandbox>;
  private closing?: Promise<void>;

  constructor(config: MCPServerConfig, launchDirectory = process.cwd()) {
    this.client = new Client({ name: "code-agent-cli", version: "0.1.0" });
    if (!/^node(?:\.exe)?$/i.test(config.command) || Object.keys(config.env ?? {}).length)
      throw sandboxUnavailable();
    this.job = prepareSandbox(
      `node ${config.args.map(quoteNodeArgument).join(" ")}`,
      ".",
      undefined,
      launchDirectory,
    );
    const { command, args, cwd, env } = this.job;
    this.transport = new StdioClientTransport({ command, args, cwd, env, stderr: "pipe" });
    this.transport.stderr?.on("data", () => undefined);
  }

  async connect(signal?: AbortSignal): Promise<void> {
    await this.client.connect(this.transport, { signal });
  }

  async listTools(signal?: AbortSignal): Promise<MCPToolDefinition[]> {
    const result = await this.client.listTools(undefined, { signal });

    return result.tools.map((tool) => ({
      name: tool.name,
      description: tool.description ?? "",
      inputSchema: tool.inputSchema,
    }));
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<MCPCallToolResult> {
    const result = await this.client.callTool({ name, arguments: args }, undefined, { signal });
    return result as MCPCallToolResult;
  }

  async close(): Promise<void> {
    this.closing ??= this.client.close().finally(this.job.cleanup);
    await this.closing;
  }
}
