import { randomBytes } from "node:crypto";
import { unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { LLMProvider } from "../../src/llm/provider.js";
import { createTaskTiming, runExecutionLoop } from "../../src/session/execution.js";
import { UsageTracker } from "../../src/session/usage.js";
import { MCPServerManager } from "../../src/tools/mcp/manager.js";
import { ToolRegistry } from "../../src/tools/registry.js";
import type { LLMToolCall } from "../../src/types/provider.js";

const tool = "mcp_demo_probe";
const prompt =
  "请务必调用一次 mcp_demo_probe，参数为 {}。然后只原样回复结果中 data 字段的字符串，不加引号或解释，不再调用工具。";

// 仅响应 MCP 握手、列举工具和一次无参调用，不接受命令、路径或外部输入。
function script(value: string) {
  return `
const lines = require("node:readline").createInterface({ input: process.stdin });
let used = false;
lines.on("line", line => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  let result;
  if (method === "initialize") {
    result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} },
      serverInfo: { name: "demo", version: "1" } };
  } else if (method === "tools/list") {
    result = { tools: [{ name: "probe", description: "返回一次随机字符串，无参数",
      inputSchema: { type: "object", properties: {}, additionalProperties: false } }] };
  } else if (method === "tools/call" && params.name === "probe" && !used &&
      Object.keys(params.arguments ?? {}).length === 0) {
    used = true;
    result = { content: [{ type: "text", text: "${value}" }] };
  } else {
    process.exit(1);
  }
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
});
`;
}

function allowed(call: LLMToolCall) {
  return call.name === tool && Object.keys(call.args).length === 0;
}

export async function checkMcp(cwd: string, provider: LLMProvider): Promise<void> {
  const value = randomBytes(6).toString("hex");
  const path = join(cwd, "server.cjs");
  const toolRegistry = new ToolRegistry();
  const manager = new MCPServerManager(
    { demo: { command: "node", args: ["server.cjs"] } },
    toolRegistry,
    { cwd },
  );
  const abortSignal = AbortSignal.timeout(120000);
  const timing = createTaskTiming();
  let id: string | undefined;
  let approved = false;
  let created = false;
  let cleanupFailed = false;
  let stage = "MCP_START";
  try {
    writeFileSync(path, script(value), { flag: "wx", mode: 0o600 });
    created = true;
    await manager.startAll(
      async (name, config) =>
        name === "demo" &&
        config.command === "node" &&
        config.args.length === 1 &&
        config.args[0] === "server.cjs" &&
        !config.env,
      abortSignal,
    );
    if (manager.getSummary().servers !== 1 || manager.getSummary().tools !== 1)
      throw new Error(stage);

    stage = "MCP_CALL";
    const result = await runExecutionLoop(
      prompt,
      {
        cwd,
        managed: true,
        config: {},
        messages: [],
        timing,
        toolRegistry,
        abortSignal,
        usageTracker: new UsageTracker(),
        skipConfirm: false,
        confirmToolCall: async (call) => {
          if (approved || !allowed(call)) return false;
          approved = true;
          return true;
        },
        provider: {
          name: provider.name,
          async chat(params) {
            const { messages, tools } = params;
            if (params.systemPrompt || tools?.length !== 1 || tools[0].name !== tool)
              throw new Error(stage);
            if (id) {
              stage = "MCP_RESULT";
              const payload = messages[2];
              if (
                !approved ||
                timing.toolCalls !== 1 ||
                messages.length !== 3 ||
                messages[1].toolCalls?.[0]?.id !== id ||
                payload.role !== "tool" ||
                payload.toolCallId !== id ||
                payload.toolName !== tool ||
                typeof payload.content !== "string"
              )
                throw new Error(stage);
              const data = JSON.parse(payload.content);
              if (data.success !== true || data.data !== value) throw new Error(stage);
            }
            const response = await provider.chat(params);
            const batch = response.toolCalls;
            if (!id) {
              if (batch?.length !== 1 || !allowed(batch[0]) || !batch[0].id?.trim())
                throw new Error(stage);
              id = batch[0].id;
            } else if (batch?.length) throw new Error(stage);
            return response;
          },
        },
      },
      2,
    );
    if (result.outcome.kind !== "completed" || result.iterations !== 2) throw new Error(stage);
    stage = "MCP_ANSWER";
    if (result.assistantContent?.trim() !== value) throw new Error(stage);
  } catch {
    throw new Error(stage);
  } finally {
    try {
      await manager.stopAll();
    } catch {
      cleanupFailed = true;
    }
    try {
      if (created) unlinkSync(path);
    } catch {
      cleanupFailed = true;
    }
  }
  if (cleanupFailed || manager.getSummary().servers || toolRegistry.has(tool))
    throw new Error("MCP_CLEANUP");
}
