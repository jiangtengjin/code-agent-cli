import { type RunOutcome, asFailure, failure } from "../core/result.js";
import { executeToolCalls, validateBatch } from "../core/tool-dispatch.js";
import type { ChatParams, LLMProvider } from "../llm/provider.js";
import type { ModeRunResult, RunContext } from "../modes/handler.js";
import { evaluateTool } from "../permissions/policy.js";
import { buildSystemPrompt } from "../rules/index.js";
import type { LLMMessage, LLMToolCall } from "../types/provider.js";
import { formatDuration } from "../utils/format.js";

export type TaskTimingStats = {
  startedAt: number;
  thinkingMs: number;
  toolMs: number;
  toolCalls: number;
  iterations: number;
};

function nowMs(): number {
  return Date.now();
}

function elapsedSince(startedAt: number): number {
  return Math.max(nowMs() - startedAt, 0);
}

export function createTaskTiming(): TaskTimingStats {
  return {
    startedAt: nowMs(),
    thinkingMs: 0,
    toolMs: 0,
    toolCalls: 0,
    iterations: 0,
  };
}

export function formatTaskTiming(stats: TaskTimingStats, finishedAt = nowMs()): string {
  const totalMs = Math.max(finishedAt - stats.startedAt, 0);
  const parts = [
    `total ${formatDuration(totalMs)}`,
    `thinking ${formatDuration(stats.thinkingMs)}`,
  ];

  if (stats.toolCalls > 0) {
    parts.push(`tools ${stats.toolCalls} calls ${formatDuration(stats.toolMs)}`);
  }

  if (stats.iterations > 1) {
    parts.push(`iterations ${stats.iterations}`);
  }

  return `Elapsed: ${parts.join(" | ")}`;
}

function assistantToolCallMessage(content: string, toolCalls: LLMToolCall[]): LLMMessage {
  return {
    role: "assistant",
    content: content || null,
    toolCalls: toolCalls.map((toolCall) => ({
      id: toolCall.id,
      type: "function",
      function: {
        name: toolCall.name,
        arguments: JSON.stringify(toolCall.args),
      },
    })),
  };
}

async function persistMessages(context: RunContext): Promise<void> {
  await context.onMessagesChanged?.([...context.messages]);
}

// 屏蔽不响应 AbortSignal 的提供方。给已经返回的用量一个事件循环的结算机会。
export async function requestModel(provider: LLMProvider, params: ChatParams) {
  const { signal } = params;
  if (!signal) return provider.chat(params);
  signal.throwIfAborted();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancel: (() => void) | undefined;
  const stopped = new Promise<never>((_, reject) => {
    cancel = () => {
      timer = setTimeout(() => reject(signal.reason), 0);
    };
    signal.addEventListener("abort", cancel, { once: true });
  });
  try {
    return await Promise.race([provider.chat(params), stopped]);
  } finally {
    if (cancel) signal.removeEventListener("abort", cancel);
    clearTimeout(timer);
  }
}

export { executeToolCalls };
export async function runExecutionLoop(
  input: string,
  context: RunContext,
  maxIterations: number,
): Promise<ModeRunResult> {
  let iterations = 0;
  let stage: "STATE_ERROR" | "MODEL_ERROR" = "STATE_ERROR";
  const signal = context.abortSignal;
  const end = (outcome: RunOutcome): ModeRunResult => ({
    outcome,
    iterations,
    reachedLimit: "code" in outcome && outcome.code === "ITERATION_LIMIT",
    assistantContent: outcome.kind === "completed" ? outcome.answer : undefined,
  });
  try {
    signal?.throwIfAborted();
    context.messages.push({ role: "user", content: input });
    await persistMessages(context);
    while (iterations < maxIterations) {
      signal?.throwIfAborted();
      iterations++;
      context.timing.iterations++;
      context.output?.onIteration?.(iterations);
      stage = "MODEL_ERROR";
      const at = nowMs();
      const response = await requestModel(context.provider, {
        messages: [...context.messages],
        systemPrompt: buildSystemPrompt(context),
        tools: context.toolRegistry.getToolDefinitions().filter(
          (tool) =>
            !context.managed ||
            evaluateTool(tool.name, {
              mode: context.mode,
              child: !!context.agentId,
              cwd: context.cwd,
            }) !== "deny",
        ),
        signal,
      }).finally(() => {
        context.timing.thinkingMs += elapsedSince(at);
      });
      context.usageTracker.record(response.usage);
      const warning = context.costTracker?.record(response.model, response.usage);
      if (response.usage) context.output?.onTokenUsage?.(response.usage);
      if (warning) context.output?.onWarning?.(warning);
      signal?.throwIfAborted();
      const calls = response.toolCalls ?? [];
      if (
        !Array.isArray(calls) ||
        !validateBatch(calls, context) ||
        (!calls.length && !response.content?.trim())
      ) {
        return end(failure("INVALID_RESPONSE", "模型回复为空或工具调用格式错误"));
      }
      stage = "STATE_ERROR";
      if (calls.length) {
        context.messages.push(assistantToolCallMessage(response.content, calls));
        await persistMessages(context);
        const stop = await executeToolCalls(calls, context);
        if (stop) return end(stop);
        continue;
      }
      if (context.requiredRules?.size)
        return end(
          failure(
            "POLICY_DENIED",
            `RULES_REQUIRED · 需按规则重新提议 ${[...context.requiredRules].join(", ")}`,
          ),
        );
      context.messages.push({ role: "assistant", content: response.content });
      await persistMessages(context);
      signal?.throwIfAborted();
      context.output?.onAssistantMessage?.(response.content);
      return end({ kind: "completed", answer: response.content });
    }
    const warning = "Reached max execution steps; the task may be incomplete.";
    context.output?.onWarning?.(warning);
    return end(failure("ITERATION_LIMIT", warning));
  } catch (error) {
    return end(asFailure(error, stage, signal));
  }
}
