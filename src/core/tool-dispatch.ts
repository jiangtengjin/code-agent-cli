import { createHash, randomUUID } from "node:crypto";
import { isFileMutation } from "../checkpoints/preview.js";
import type { RunContext } from "../modes/handler.js";
import { evaluateTool } from "../permissions/policy.js";
import { resolveTrust } from "../permissions/trust.js";
import { requireRules, resolveRules } from "../rules/index.js";
import type { LLMToolCall } from "../types/provider.js";
import type { ToolResult } from "../types/tool.js";
import { redact } from "../utils/redact.js";
import { type RunOutcome, asFailure, failure } from "./result.js";

export function validateBatch(calls: LLMToolCall[], ctx: RunContext) {
  const seen = new Set<string>();
  for (const call of calls) {
    if (
      typeof call?.id !== "string" ||
      !call.id.trim() ||
      seen.has(call.id) ||
      typeof call.name !== "string" ||
      !call.name.trim() ||
      !call.args ||
      typeof call.args !== "object" ||
      Array.isArray(call.args)
    )
      return false;
    seen.add(call.id);
    const schema = ctx.toolRegistry.get(call.name)?.parameters;
    if (
      Array.isArray(schema?.required) &&
      schema.required.some((key) => !Object.hasOwn(call.args, key))
    )
      return false;
    for (const [key, spec] of Object.entries(schema?.properties ?? {}) as [
      string,
      { type?: string; enum?: unknown[] },
    ][]) {
      const value = call.args[key];
      if (value === undefined) continue;
      if (spec.enum && !spec.enum.includes(value)) return false;
      if (
        typeof spec.type === "string" &&
        (spec.type === "integer"
          ? !Number.isInteger(value)
          : spec.type === "array"
            ? !Array.isArray(value)
            : value === null || Array.isArray(value) || spec.type !== String(typeof value))
      )
        return false;
    }
  }
  return true;
}

export async function dispatchTool(
  call: LLMToolCall,
  ctx: RunContext,
  validation = false,
): Promise<ToolResult> {
  const tool = ctx.toolRegistry.get(call.name);
  const signal = ctx.abortSignal ?? new AbortController().signal;
  let started: number | undefined;
  try {
    signal.throwIfAborted();
    if (!tool) throw failure("POLICY_DENIED", `Unknown tool: ${call.name}`);
    const decision = () =>
      ctx.managed
        ? evaluateTool(call.name, {
            mode: ctx.mode,
            child: !!ctx.agentId,
            cwd: ctx.cwd,
            args: call.args,
            permissions: ctx.approvals?.permissions,
          })
        : tool.requiresConfirm
          ? "ask"
          : "allow";
    const policy = decision();
    if (policy === "deny") throw failure("POLICY_DENIED", `当前角色或工作区禁止 ${call.name}`);
    const fingerprint = createHash("sha256")
      .update(
        JSON.stringify([
          ctx.stepId ?? ctx.run?.runId,
          call.name,
          Object.entries(call.args).sort(([a], [b]) => a.localeCompare(b)),
        ]),
      )
      .digest("hex");
    if (!validation && ctx.confirmedActions?.includes(fingerprint))
      return {
        success: true,
        status: "skipped",
        effect: "none",
        data: "已核对生效，未重复执行，无新增验证证据",
      };
    const trust = ctx.managed ? resolveTrust(ctx.cwd) : undefined;
    const changes = ctx.managed && isFileMutation(call.name) ? ctx.changes?.() : undefined;
    if (ctx.managed && isFileMutation(call.name) && !changes)
      throw failure("STATE_ERROR", "未建立变更日志");
    const version = changes
      ? resolveRules(ctx.cwd ?? process.cwd(), String(call.args.path)).version
      : undefined;
    let prepared = await changes?.prepare(call.name, call.args);
    const volatile =
      changes && (ctx.config.sessions?.enabled === false || !ctx.config.sessions?.storePath);
    const preapproved =
      validation &&
      ctx.verify?.preapproved &&
      trust?.trusted &&
      call.args.command === ctx.verify.command &&
      ctx.verify.cwd === call.args.cwd;
    const ask = volatile || (policy === "ask" && !preapproved);
    const checkPermission = () => {
      if (trust) {
        const currentTrust = resolveTrust(ctx.cwd);
        if (currentTrust.digest !== trust.digest || currentTrust.trusted !== trust.trusted)
          throw failure("POLICY_DENIED", "信任或项目配置已变更");
      }
      const current = decision();
      if (current === "deny" || (current === "ask" && !ask && !preapproved))
        throw failure("POLICY_DENIED", "授权已失效");
      if (
        changes &&
        resolveRules(ctx.cwd ?? process.cwd(), String(call.args.path)).version !== version
      )
        throw failure("CONFLICT", "审批期间项目规则变化，请重新提议");
    };
    for (;;) {
      ctx.output?.onToolPrepared?.(call);
      if (ask && !prepared?.unchanged) {
        if (ctx.nonInteractive) throw failure("APPROVAL_REQUIRED", `需要批准 ${call.name}`);
        const preview =
          prepared?.preview ?? `模型 ${ctx.config.model?.model ?? "默认"} · 仅此次 ${call.name}`;
        const ok = await ctx.confirmToolCall(call, preview);
        signal.throwIfAborted();
        if (!ok) throw failure("USER_REJECTED", `已拒绝 ${call.name}`);
      }
      checkPermission();
      if (prepared && changes && ask && !prepared.unchanged) {
        const checked = await changes.prepare(call.name, call.args);
        if (checked.binding !== prepared.binding) {
          ctx.approvals?.discardGrant(call);
          prepared = checked;
          continue;
        }
      }
      break;
    }
    signal.throwIfAborted();
    const external = call.name.startsWith("mcp_") || call.name === "run_terminal";
    try {
      if (external && ctx.run)
        await ctx
          .changes?.()
          .recordExternal(ctx.run.runId, `${call.name} ${call.args.command ?? ""}`);
      await ctx.onCall?.({
        callId: call.id,
        name: call.name,
        target: String(call.args.path ?? call.args.command ?? call.name),
        at: new Date().toISOString(),
        external,
        fingerprint,
      });
    } catch (error) {
      throw asFailure(error, "STATE_ERROR");
    }
    // 写调用日志时可能有其他实例撤销许可。尚未启动的动作不应留作未决调用。
    try {
      signal.throwIfAborted();
      if (ctx.managed) checkPermission();
    } catch (error) {
      try {
        await ctx.onCall?.();
      } catch (stateError) {
        throw asFailure(stateError, "STATE_ERROR");
      }
      throw error;
    }
    started = Date.now();
    ctx.timing.toolCalls++;
    ctx.output?.onToolStart?.(call);
    const result =
      prepared && changes
        ? await changes.commit(prepared, {
            signal,
            runId: ctx.run?.runId ?? randomUUID(),
            callId: call.id,
          })
        : await tool.execute(call.args, { signal, callId: call.id, cwd: ctx.cwd });
    if (ctx.run && (validation || ctx.verificationCall === call.id)) {
      ctx.run.verification = result.success ? "passed" : "failed";
      ctx.run.diagnostics.push({
        callId: call.id,
        code: "VERIFY",
        message: JSON.stringify(redact(result)).slice(0, 1024),
      });
      if (!result.success && (!result.code || ["TOOL_ERROR", "TOOL_TIMEOUT"].includes(result.code)))
        result.code = "VERIFY_FAILED";
    }
    if (result.changeId && ctx.run?.verification === "passed") ctx.run.verification = "failed";
    if (result.changeId) ctx.run?.changeIds.push(result.changeId);
    if (result.success && (external || result.changeId)) {
      try {
        await ctx.onApplied?.({
          fingerprint,
          changeId: result.changeId,
          target: String(call.args.path ?? call.name),
        });
      } catch (error) {
        throw asFailure(error, "STATE_ERROR");
      }
    }
    if (result.effect !== "unknown") {
      try {
        await ctx.onCall?.();
      } catch (error) {
        throw asFailure(error, "STATE_ERROR");
      }
    }
    if (ctx.managed && !signal.aborted && result.success && result.effect !== "unknown") {
      try {
        ctx.approvals?.commitGrant(call);
      } catch {
        const message = "操作已成功，但未能保存许可。下次执行前仍需审批。";
        ctx.output?.onWarning?.(message);
        ctx.run?.diagnostics.push({ callId: call.id, code: "STATE_ERROR", message });
      }
    }
    return result;
  } catch (error) {
    const reason = asFailure(error, "TOOL_ERROR", signal);
    return {
      success: false,
      code: reason.code,
      error: reason.message,
      status:
        reason.kind === "cancelled" ? "cancelled" : reason.kind === "blocked" ? "denied" : "failed",
    };
  } finally {
    ctx.approvals?.discardGrant(call);
    if (started !== undefined) ctx.timing.toolMs += Date.now() - started;
  }
}

// 协议 ID 可能跨批重复，界面、审批和日志只使用本地 ID。
export async function executeToolCalls(
  calls: LLMToolCall[],
  ctx: RunContext,
): Promise<RunOutcome | undefined> {
  let stop: RunOutcome | undefined;
  let required: ReturnType<typeof requireRules>;
  try {
    required = requireRules(ctx, calls);
  } catch (error) {
    stop = asFailure(error, "POLICY_DENIED");
  }
  if (required)
    ctx.requiredRules = new Set([...(ctx.requiredRules ?? []), ...(ctx.ruleTargets ?? [])]);
  const batch = [ctx.run?.runId ?? randomUUID(), ctx.agentId ?? "main", ctx.timing.iterations].join(
    "/",
  );
  for (const [i, request] of calls.entries()) {
    const call = { ...request, id: `${batch}/${i}` };
    const at = ctx.timing.toolMs;
    const result: ToolResult = required
      ? required.call === request
        ? {
            success: false,
            status: "needs_context",
            effect: "none",
            code: "RULES_REQUIRED",
            error: `请依据路径规则重新提议 ${String(call.args.path)} ${required.version}`,
          }
        : { success: false, status: "skipped", effect: "none" }
      : stop
        ? { success: false, status: "skipped", effect: "none", error: "前序操作已停止" }
        : await dispatchTool(call, ctx);
    if (result.success && isFileMutation(call.name))
      ctx.requiredRules?.delete(String(call.args.path));
    ctx.output?.onToolResult?.(call, result, ctx.timing.toolMs - at);
    ctx.messages.push({
      role: "tool",
      toolCallId: request.id,
      toolName: request.name,
      content: JSON.stringify(
        redact(
          result.metadata?.diff
            ? { ...result, metadata: { ...result.metadata, diff: undefined } }
            : result,
        ),
      ),
    });
    await ctx.onMessagesChanged?.([...ctx.messages]);
    if (!stop && !required) {
      if (ctx.abortSignal?.aborted) stop = failure("INTERRUPTED", "当前执行已中断");
      else if (result.effect === "unknown")
        stop = failure("EFFECT_UNKNOWN", result.error ?? call.name);
      else if (!result.success)
        stop = asFailure(
          Object.assign(new Error(result.error ?? call.name), { code: result.code }),
          "TOOL_ERROR",
        );
    }
  }
  return stop;
}
