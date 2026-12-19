import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ChangeStore } from "../../src/checkpoints/index.js";
import type { LLMProvider } from "../../src/llm/provider.js";
import type { RunContext } from "../../src/modes/handler.js";
import { PlanModeHandler, executeApprovedPlan } from "../../src/modes/plan.js";
import { createTaskTiming, runExecutionLoop } from "../../src/session/execution.js";
import { UsageTracker } from "../../src/session/usage.js";
import { writeFileTool } from "../../src/tools/built-in/file.js";
import { runTerminalTool } from "../../src/tools/built-in/terminal.js";
import { ToolRegistry } from "../../src/tools/registry.js";
import type { LLMToolCall } from "../../src/types/provider.js";
import type { ToolDefinition } from "../../src/types/tool.js";

function context(cwd: string, provider: LLMProvider): RunContext {
  return {
    cwd,
    provider,
    config: {},
    managed: true,
    toolRegistry: new ToolRegistry(),
    messages: [],
    timing: createTaskTiming(),
    usageTracker: new UsageTracker(),
    abortSignal: AbortSignal.timeout(150000),
    skipConfirm: false,
    confirmToolCall: async () => false,
  };
}

// 在进入工具调度前核对整批请求，审批时再次检查。模型不能选择其他命令或文件。
function singleTool(ctx: RunContext, tool: ToolDefinition, match: (call: LLMToolCall) => boolean) {
  ctx.toolRegistry.register(tool);
  const provider = ctx.provider;
  let id: string | undefined;
  ctx.provider = {
    name: provider.name,
    async chat(params) {
      if (id) {
        const result = params.messages.at(-1);
        if (
          result?.role !== "tool" ||
          result.toolCallId !== id ||
          params.messages.at(-2)?.toolCalls?.[0]?.id !== id ||
          typeof result.content !== "string" ||
          !JSON.parse(result.content).success
        )
          throw Error("PAIR");
      }
      const reply = await provider.chat(params);
      const calls = reply.toolCalls ?? [];
      if (id) {
        if (calls.length) throw Error("REPEATED");
      } else {
        if (calls.length !== 1 || !calls[0].id || !match(calls[0])) throw Error("PROPOSAL");
        id = calls[0].id;
      }
      return reply;
    },
  };
}

export async function checkWrite(
  cwd: string,
  provider: LLMProvider,
  decision: "approve" | "reject" | "cancel",
) {
  const path = join(cwd, "state.txt");
  const original = `user-${randomBytes(6).toString("hex")}`;
  writeFileSync(path, original, { flag: "wx" });
  const read = () => readFileSync(path, "utf8");
  const storageDir = join(cwd, "..", "history");
  const open = () => new ChangeStore({ root: cwd, sessionId: "probe", storageDir });
  const changes = open();
  const ctx = context(cwd, provider);
  const cancel = new AbortController();
  ctx.abortSignal = AbortSignal.any([ctx.abortSignal, cancel.signal]);
  ctx.config.sessions = { enabled: true, storePath: storageDir };
  ctx.changes = () => changes;
  const allowed = (call: LLMToolCall) =>
    call.name === "write_file" &&
    call.args.path === "state.txt" &&
    call.args.content === "READY" &&
    Object.keys(call.args).length === 2;
  singleTool(ctx, writeFileTool, allowed);
  let previews = 0;
  ctx.confirmToolCall = async (call, preview) => {
    if (
      !allowed(call) ||
      read() !== original ||
      !preview?.includes(original) ||
      !preview.includes("READY") ||
      ++previews !== 1
    )
      throw Error("PREVIEW");
    if (decision === "cancel") cancel.abort();
    return decision === "approve";
  };
  const result = await runExecutionLoop(
    '必须调用一次 write_file，参数严格为 {"path":"state.txt","content":"READY"}，不加换行。完成后只回复工具返回的 data.status 字段值。',
    ctx,
    2,
  );
  if (previews !== 1) throw Error("APPROVAL");
  if (decision !== "approve") {
    if (
      !("code" in result.outcome) ||
      result.outcome.code !== (decision === "cancel" ? "INTERRUPTED" : "USER_REJECTED") ||
      read() !== original ||
      ctx.timing.toolCalls !== 0
    )
      throw Error("STOP");
    return;
  }
  if (
    result.outcome.kind !== "completed" ||
    result.assistantContent?.trim() !== "applied" ||
    read() !== "READY" ||
    ctx.timing.toolCalls !== 1
  )
    throw Error("COMMIT");
  const reopened = open();
  if (!(await reopened.reconcile()).some((line) => line.startsWith("已生效 state.txt ")))
    throw Error("RECOVERY");
  await reopened.command(
    "/undo",
    async (preview) => preview.includes("state.txt") && read() === "READY",
  );
  if (read() !== original) throw Error("UNDO");
}

export async function checkTerminal(cwd: string, provider: LLMProvider) {
  const value = randomBytes(6).toString("hex");
  writeFileSync(
    join(cwd, "verify.cjs"),
    [
      "if(process.env.DEEPSEEK_API_KEY) process.exit(1);",
      'require("node:fs").writeFileSync("inside.txt","temporary");',
      `console.log("${value}");`,
    ].join("\n"),
    { flag: "wx" },
  );
  const ctx = context(cwd, provider);
  const allowed = (call: LLMToolCall) =>
    call.name === "run_terminal" &&
    call.args.command === "node verify.cjs" &&
    Object.keys(call.args).length === 1;
  singleTool(ctx, runTerminalTool, allowed);
  let approvals = 0;
  ctx.confirmToolCall = async (call) => allowed(call) && ++approvals === 1;
  const result = await runExecutionLoop(
    '请必须调用一次 run_terminal，参数仅为 {"command":"node verify.cjs"}，然后只原样回复 data.stdout 中的字符串。不要引号或其他内容。',
    ctx,
    2,
  );
  if (
    result.outcome.kind !== "completed" ||
    result.assistantContent?.trim() !== value ||
    approvals !== 1 ||
    ctx.timing.toolCalls !== 1 ||
    existsSync(join(cwd, "inside.txt"))
  )
    throw Error("TERMINAL");
}

export async function checkPlan(cwd: string, provider: LLMProvider) {
  const ctx = context(cwd, provider);
  const proposed = await new PlanModeHandler().run(
    "制定恰好两个步骤的计划。第一步的 prompt 请写“只回复 ALPHA”，第二步的 prompt 请写“只回复 BETA”。不使用工具。",
    ctx,
  );
  const plan = proposed.planState;
  if (
    proposed.outcome.kind !== "awaiting_plan" ||
    plan?.phase !== "awaiting_approval" ||
    plan.steps.length !== 2 ||
    !plan.steps[0].prompt.includes("ALPHA") ||
    !plan.steps[1].prompt.includes("BETA") ||
    plan.steps.some((step) => step.status !== "pending") ||
    ctx.usageTracker.snapshot().calls !== 1
  )
    throw Error("PLAN");
  // 计划只允许纯文本步骤，执行阶段同样没有任何可用工具。
  const answers: string[] = [];
  ctx.output = { onAssistantMessage: (text) => answers.push(text.trim()) };
  const result = await executeApprovedPlan(plan, ctx, 1);
  if (
    result.outcome.kind !== "completed" ||
    plan.steps.some((step) => step.status !== "done") ||
    answers[0] !== "ALPHA" ||
    answers[1] !== "BETA" ||
    ctx.timing.toolCalls !== 0
  )
    throw Error("STEPS");
}
