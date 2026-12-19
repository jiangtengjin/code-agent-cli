import { randomUUID } from "node:crypto";
import type { ModeHandler, RunContext } from "../modes/handler.js";
import { executeApprovedPlan } from "../modes/plan.js";
import { resolveTrust } from "../permissions/trust.js";
import type { PlanState } from "../types/plan.js";
import { type RunOutcome, type RunResult, asFailure, failure } from "./result.js";
import { dispatchTool } from "./tool-dispatch.js";

export function newRun(taskId: string = randomUUID()): RunResult {
  return {
    taskId,
    runId: randomUUID(),
    iterations: 0,
    diagnostics: [],
    changeIds: [],
    verification: "not_requested",
    outcome: failure("INTERNAL_ERROR", "执行未结算"),
  };
}

async function dispatch(
  input: string,
  handler: ModeHandler,
  ctx: RunContext,
  plan?: PlanState,
): Promise<RunOutcome> {
  if (!input.trim()) return failure("CONFIG_ERROR", "任务不能为空");
  ctx.abortSignal.throwIfAborted();
  if (ctx.review && !(plan && /^(?:no?|取消|停止)$/iu.test(input)))
    return failure(
      "EFFECT_UNKNOWN",
      `待核对 ${ctx.review.target} ${ctx.review.at} /reconcile ${ctx.review.callId} applied|not-applied`,
    );
  if (handler.mode === "plan" && plan) {
    if (/^(?:no?|取消|停止)$/iu.test(input)) {
      await ctx.onPlanStateChanged?.(undefined);
      return failure("PLAN_DISCARDED", "已取消当前计划");
    }
    const paused = plan.phase === "paused" || plan.phase === "verification";
    if (paused ? input === "继续" : /^(?:y|yes|确认|执行)$/iu.test(input)) {
      return (await executeApprovedPlan(plan, ctx, handler.maxIterations)).outcome;
    }
    if (paused || input === "继续")
      return failure("APPROVAL_REQUIRED", paused ? "请输入继续或取消" : "请确认计划或取消");
    ctx.priorPlan = plan;
    return (await handler.run(`${plan.originalTask}\n\n用户反馈：${input}`, ctx)).outcome;
  }
  const result = await handler.run(input, ctx);
  return result.outcome;
}

export async function coordinateRun(
  input: string,
  handler: ModeHandler,
  ctx: RunContext,
  plan?: PlanState,
): Promise<RunResult> {
  ctx.run ??= newRun(plan?.taskId);
  const run = ctx.run;
  if (plan?.verify) ctx.verify = { ...plan.verify, preapproved: false };
  if (ctx.verify) run.verification = "pending";
  ctx.mode = handler.mode;
  const diagnostic = (error: unknown, code: "STATE_ERROR" | "CLEANUP_ERROR") => {
    const reason = asFailure(error, code);
    run.diagnostics.push({ code, message: reason.message });
    if (!("code" in run.outcome)) run.outcome = reason;
  };
  let started = false;
  try {
    await ctx.onRunChanged?.(run, false);
    started = true;
    await ctx.onStatusChanged?.("running");
    try {
      if (
        !ctx.review &&
        ctx.mcp &&
        !ctx.nonInteractive &&
        handler.mode !== "edit" &&
        (handler.mode !== "plan" || (plan && /^(y|yes|确认|执行|继续)$/i.test(input))) &&
        Object.keys(ctx.config.mcpServers ?? {}).length &&
        resolveTrust(ctx.cwd).trusted
      ) {
        const manager = ctx.mcp();
        ctx.cleanup = async () => {
          await manager.stopAll?.();
        };
        await manager.startAll(async (name, config) => {
          const ok = await ctx.confirmToolCall(
            {
              id: randomUUID(),
              name: "mcp_start",
              args: { name, command: config.command, args: config.args },
            },
            "启动外部服务，副作用无法通过 /undo 恢复",
          );
          ctx.abortSignal.throwIfAborted();
          if (!ok) throw failure("USER_REJECTED", `已拒绝启动 ${name}`);
          return true;
        }, ctx.abortSignal);
      }
      run.outcome = await dispatch(input, handler, ctx, plan);
      if (run.outcome.kind === "completed" && ctx.verify) {
        const call = {
          id: `${run.runId}/verify`,
          name: "run_terminal",
          args: { command: ctx.verify.command, cwd: ctx.verify.cwd },
        };
        const at = ctx.timing.toolMs;
        const result = await dispatchTool(call, ctx, true);
        ctx.output?.onToolResult?.(call, result, ctx.timing.toolMs - at);
        if (!result.success)
          run.outcome = asFailure(
            Object.assign(new Error(result.error ?? "验证失败"), { code: result.code }),
            "VERIFY_FAILED",
            ctx.abortSignal,
          );
      }
      if (
        run.outcome.kind === "completed" &&
        (run.verification === "pending" || run.verification === "failed")
      )
        run.outcome = failure("VERIFY_FAILED", "验证未通过或文件已变化");
    } catch (error) {
      run.outcome = asFailure(error, "MODEL_ERROR", ctx.abortSignal);
    }
  } catch (error) {
    run.outcome = asFailure(error, "STATE_ERROR", ctx.abortSignal);
  }
  run.iterations = ctx.timing.iterations;
  try {
    await ctx.cleanup?.();
  } catch (error) {
    diagnostic(error, "CLEANUP_ERROR");
  }
  if (ctx.abortSignal.aborted && !("code" in run.outcome))
    run.outcome = failure("INTERRUPTED", "当前执行已中断");
  try {
    if (!started) return run;
    await ctx.onStatusChanged?.(
      run.outcome.kind === "awaiting_plan"
        ? "awaiting_plan_approval"
        : run.outcome.kind === "cancelled" && run.outcome.code === "INTERRUPTED"
          ? "interrupted"
          : "idle",
      "code" in run.outcome ? run.outcome.code : undefined,
    );
    if (run.outcome.kind === "completed" && plan?.phase === "verification")
      await ctx.onPlanStateChanged?.(undefined);
    await ctx.onRunChanged?.(run, true);
  } catch (error) {
    diagnostic(error, "STATE_ERROR");
  } finally {
    try {
      await ctx.release?.();
    } catch (error) {
      diagnostic(error, "CLEANUP_ERROR");
    }
  }
  if (run.outcome.kind === "completed" && plan?.phase === "verification")
    ctx.output?.onAssistantMessage?.(run.outcome.answer);
  return run;
}
