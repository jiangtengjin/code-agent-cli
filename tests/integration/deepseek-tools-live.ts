import { randomBytes } from "node:crypto";
import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OpenAICompatibleProvider } from "../../src/llm/adapters/openai-compat.js";
import { createTaskTiming, runExecutionLoop } from "../../src/session/execution.js";
import { UsageTracker } from "../../src/session/usage.js";
import { readFileTool } from "../../src/tools/built-in/file.js";
import { ToolRegistry } from "../../src/tools/registry.js";
import type { LLMToolCall } from "../../src/types/provider.js";

const model = "deepseek-flash";
const file = "probe.txt";
const prompt =
  '请务必调用一次 read_file，参数仅为 {"path":"probe.txt"}。读到文件后只原样回复 data.content 中的字符串，不要引号、解释或格式标记，不再调用工具。';

function allowed(call: LLMToolCall) {
  return (
    call.name === readFileTool.name &&
    call.args.path === file &&
    Object.keys(call.args).every(
      (key) =>
        key === "path" ||
        (key === "offset" && call.args.offset === 1) ||
        (key === "limit" && Number.isSafeInteger(call.args.limit) && Number(call.args.limit) >= 1),
    )
  );
}

// 通过项目执行循环进行一次只读验收。公开报告只包含固定标签和已校验的计数。
export async function checkDeepSeekTools(apiKey?: string) {
  let calls = 0;
  let stage = "credential";
  const timing = createTaskTiming();
  const usageTracker = new UsageTracker();
  const fail = (reason: string) => ({
    ok: false as const,
    model,
    stage,
    reason,
    calls,
    reads: timing.toolCalls,
  });
  if (!apiKey?.trim()) return fail("MISSING_SECRET");
  const cwd = mkdtempSync(join(tmpdir(), "deepseek-tools-"));
  const path = join(cwd, file);
  let created = false;
  try {
    stage = "fixture";
    const value = randomBytes(8).toString("hex");
    writeFileSync(path, value, { flag: "wx", mode: 0o600 });
    created = true;
    const toolRegistry = new ToolRegistry();
    toolRegistry.register(readFileTool);
    const provider = new OpenAICompatibleProvider({
      apiKey: apiKey.trim(),
      model,
      baseUrl: "https://api.deepseek.com/v1",
    });
    let id: string | undefined;
    const result = await runExecutionLoop(
      prompt,
      {
        cwd,
        managed: true,
        config: {},
        messages: [],
        timing,
        toolRegistry,
        usageTracker,
        abortSignal: AbortSignal.timeout(90000),
        skipConfirm: false,
        confirmToolCall: async (call) => allowed(call),
        provider: {
          name: provider.name,
          async chat(params) {
            const messages = params.messages;
            stage = "isolation";
            // 拒绝发送本机全局规则，防止临时目录之外的上下文进入请求。
            if (
              params.systemPrompt ||
              calls >= 2 ||
              params.tools?.length !== 1 ||
              params.tools[0].name !== readFileTool.name ||
              messages[0]?.content !== prompt
            )
              throw new Error(stage);
            if (calls === 1) {
              stage = "tool_result";
              const tool = messages[2];
              if (
                timing.toolCalls !== 1 ||
                !id ||
                messages[1]?.toolCalls?.[0]?.id !== id ||
                tool?.role !== "tool" ||
                tool.toolCallId !== id ||
                typeof tool.content !== "string"
              )
                throw new Error(stage);
              const data = JSON.parse(tool.content);
              if (!data.success || data.data?.content !== value) throw new Error(stage);
            }
            stage = calls === 0 ? "request" : "follow_up";
            calls++;
            const response = await provider.chat({ ...params, maxTokens: 512 });
            stage = "usage";
            const usage = response.usage;
            if (
              !usage ||
              ![usage.promptTokens, usage.completionTokens, usage.totalTokens].every(
                (n) => Number.isSafeInteger(n) && n > 0,
              ) ||
              usage.totalTokens !== usage.promptTokens + usage.completionTokens
            )
              throw new Error(stage);
            stage = "tool_call";
            if (calls === 1) {
              const batch = response.toolCalls;
              if (batch?.length !== 1 || !allowed(batch[0])) throw new Error(stage);
              id = batch[0].id;
              stage = "read_file";
            } else if (response.toolCalls?.length) throw new Error(stage);
            return response;
          },
        },
      },
      2,
    );
    if (result.outcome.kind !== "completed")
      return fail("code" in result.outcome ? result.outcome.code : "INCOMPLETE");
    stage = "answer";
    if (calls !== 2 || result.assistantContent?.trim() !== value) return fail("WRONG_ANSWER");
    return {
      ok: true as const,
      model,
      calls,
      reads: timing.toolCalls,
      usage: usageTracker.snapshot(),
    };
  } catch {
    return fail("CHECK_FAILED");
  } finally {
    if (created) unlinkSync(path);
    rmdirSync(cwd);
  }
}
