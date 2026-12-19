import { randomBytes } from "node:crypto";
import { unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createSpawnAgentTool } from "../../src/agents/spawn.js";
import type { LLMProvider } from "../../src/llm/provider.js";
import type { RunContext } from "../../src/modes/handler.js";
import { createTaskTiming, runExecutionLoop } from "../../src/session/execution.js";
import { UsageTracker } from "../../src/session/usage.js";
import { readFileTool } from "../../src/tools/built-in/file.js";
import { ToolRegistry } from "../../src/tools/registry.js";

const delegation = { agent_type: "reader", task: "read child.txt" };
const read = { path: "child.txt" };
const prompt = `请只调用一次 spawn_agent，严格使用以下参数原文 ${JSON.stringify(delegation)}。不要自己读文件。收到结果后仅原样回复 data.result 的值，不加引号或解释。`;
const instruction = `只调用一次 read_file，参数严格为 ${JSON.stringify(read)}。之后仅原样回复 data.content 的值，不加引号或解释。`;

function requireCheck(ok: unknown): asserts ok {
  if (!ok) throw new Error("CHILD_CHECK_FAILED");
}

export async function checkChild(cwd: string, provider: LLMProvider): Promise<void> {
  const path = join(cwd, read.path);
  const value = randomBytes(6).toString("hex");
  const registry = new ToolRegistry();
  const expectedUsage = new UsageTracker();
  const ids: string[] = [];
  let calls = 0;
  const parent: RunContext = {
    cwd,
    managed: true,
    config: {},
    messages: [],
    timing: createTaskTiming(),
    usageTracker: new UsageTracker(),
    abortSignal: AbortSignal.timeout(180000),
    toolRegistry: registry,
    skipConfirm: false,
    confirmToolCall: async () => false,
    provider: {
      name: provider.name,
      async chat(params) {
        // 固定顺序为父委派、子读取、子回答、父回答。先校验上下文再发出请求。
        requireCheck(calls < 4);
        const child = calls === 1 || calls === 2;
        const followup = calls >= 2;
        const { messages, tools, systemPrompt } = params;
        const toolName = child ? "read_file" : "spawn_agent";
        requireCheck(systemPrompt === (child ? instruction : undefined));
        requireCheck(
          isDeepStrictEqual(
            tools?.map((t) => t.name),
            child ? ["read_file"] : ["read_file", "spawn_agent"],
          ),
        );
        requireCheck(messages.length === (followup ? 3 : 1));
        requireCheck(
          messages[0].role === "user" && messages[0].content === (child ? delegation.task : prompt),
        );
        if (followup) {
          const [, assistant, tool] = messages;
          const id = ids[child ? 1 : 0];
          requireCheck(assistant.role === "assistant" && assistant.toolCalls?.length === 1);
          requireCheck(
            assistant.toolCalls[0].id === id && assistant.toolCalls[0].function.name === toolName,
          );
          requireCheck(
            tool.role === "tool" && tool.toolName === toolName && tool.toolCallId === id,
          );
          const result = JSON.parse(String(tool.content));
          requireCheck(result.success === true);
          if (child) requireCheck(result.data.content === value);
          else
            requireCheck(
              isDeepStrictEqual(result.data, { agent: "reader", result: value, iterations: 2 }),
            );
        }
        calls++;
        const response = await provider.chat(params);
        requireCheck(response.usage);
        expectedUsage.record(response.usage);
        if (followup) {
          requireCheck(!response.toolCalls?.length && response.content.trim() === value);
        } else {
          requireCheck(response.toolCalls?.length === 1);
          const call = response.toolCalls[0];
          requireCheck(
            call.id.trim() &&
              call.name === toolName &&
              isDeepStrictEqual(call.args, child ? read : delegation),
          );
          ids.push(call.id);
        }
        return response;
      },
    },
  };
  registry.register(readFileTool);
  registry.register(
    createSpawnAgentTool({
      parentContext: () => parent,
      definitions: [
        {
          name: delegation.agent_type,
          description: "只读文件，返回文件内容",
          source: "builtin",
          tools: ["read_file"],
          maxIterations: 2,
          systemPrompt: instruction,
        },
      ],
    }),
  );
  writeFileSync(path, value, { flag: "wx", mode: 0o600 });
  try {
    const result = await runExecutionLoop(prompt, parent, 2);
    requireCheck(result.outcome.kind === "completed" && result.assistantContent?.trim() === value);
    requireCheck(calls === 4 && parent.timing.toolCalls === 1 && parent.messages.length === 4);
    requireCheck(isDeepStrictEqual(parent.usageTracker.snapshot(), expectedUsage.snapshot()));
  } finally {
    unlinkSync(path);
  }
}
