import { randomUUID } from "node:crypto";
import { parse } from "jsonc-parser";
import { asFailure } from "../core/result.js";
import { buildSystemPrompt } from "../rules/index.js";
import { requestModel, runExecutionLoop } from "../session/execution.js";
import type { PlanState } from "../types/plan.js";
import type { LLMResponse } from "../types/provider.js";
import type { ModeHandler, ModeRunResult, RunContext } from "./handler.js";

type ParsedPlanResponse = {
  summary: string;
  steps: Array<{
    title: string;
    prompt: string;
  }>;
};

const PLAN_SYSTEM_PROMPT = [
  "You are in plan mode.",
  "Analyze the user's task and return an actionable execution plan.",
  'Return only a JSON object in this exact shape: {"summary":"...","steps":[{"title":"...","prompt":"..."}]}.',
  "Do not use markdown fences, comments, or trailing explanations.",
  "Use 1 to 8 steps. Each prompt must be directly executable by the coding agent.",
].join("\n");

const PLAN_PREFIX_REGEX =
  /^(?:\[plan\]\s*|plan[:：]\s*|here is the plan[:：]?\s*|plan summary[:：]?\s*|steps[:：]\s*|以下是(?:执行)?计划[:：]?\s*|下面是(?:执行)?计划[:：]?\s*|计划如下[:：]?\s*|我会按以下步骤(?:执行|分析)?[:：]?\s*)/iu;
const LIST_MARKER_REGEX =
  /^\s*(?:[-*+]\s+|\d{1,2}[.)、]\s+|step\s*\d+\s*[:.)-]?\s+|[一二三四五六七八九十]+[、.)]\s+|第\s*[0-9一二三四五六七八九十]+\s*(?:步|阶段)[：:、.\s-]*)/iu;
const INLINE_STEP_BREAK_REGEX =
  /([。；;])\s*(?=(?:第\s*[0-9一二三四五六七八九十]+\s*(?:步|阶段)|step\s*\d+\s*[:.)-]?\s+|\d{1,2}[.)、]\s+))/giu;

function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function cleanupPrompt(text: string): string {
  return normalizeWhitespace(text.replace(/^[\s"'`]+|[\s"'`]+$/g, ""));
}

function cleanupTitle(text: string): string {
  return cleanupPrompt(text)
    .replace(/[。．.;；:：]+$/u, "")
    .trim();
}

function cleanupSummary(text: string): string {
  return cleanupPrompt(text).replace(PLAN_PREFIX_REGEX, "").trim();
}

function defaultSummary(originalTask: string, stepsCount: number): string {
  const normalizedTask = cleanupPrompt(originalTask);
  if (normalizedTask) {
    return `Plan for: ${normalizedTask}`;
  }

  return `Generated ${stepsCount} plan steps`;
}

function stripCodeFences(content: string): string {
  return content
    .replace(/```(?:jsonc?|javascript|js|markdown)?\s*/giu, "")
    .replace(/```/g, "")
    .trim();
}

function extractJsonPayload(content: string): string | null {
  const trimmed = content.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    return trimmed;
  }

  const fencedMatch = /```(?:jsonc?|javascript|js)?\s*([\s\S]+?)\s*```/iu.exec(trimmed);
  if (fencedMatch) {
    return fencedMatch[1].trim();
  }

  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start >= 0 && end > start) {
    return trimmed.slice(start, end + 1);
  }

  return null;
}

function getFirstString(record: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && cleanupPrompt(value)) {
      return value;
    }
  }

  return undefined;
}

function deriveStepTitle(prompt: string): string {
  const normalized = cleanupPrompt(prompt);
  const colonMatch = /^(.{3,80}?)[：:]\s+.+$/u.exec(normalized);
  if (colonMatch) {
    return cleanupTitle(colonMatch[1]);
  }

  const dashMatch = /^(.{3,80}?)\s[-–—]\s+.+$/u.exec(normalized);
  if (dashMatch) {
    return cleanupTitle(dashMatch[1]);
  }

  return cleanupTitle(normalized);
}

function normalizePlanStep(value: unknown): { title: string; prompt: string } | null {
  if (typeof value === "string") {
    const prompt = cleanupPrompt(value);
    if (!prompt) {
      return null;
    }

    return {
      title: deriveStepTitle(prompt),
      prompt,
    };
  }

  if (!value || typeof value !== "object") {
    return null;
  }

  const record = value as Record<string, unknown>;
  const promptCandidate =
    getFirstString(record, ["prompt", "task", "instruction", "description", "title", "name"]) ?? "";
  const prompt = cleanupPrompt(promptCandidate);
  if (!prompt) {
    return null;
  }

  const titleCandidate =
    getFirstString(record, ["title", "name", "step", "task", "summary"]) ?? prompt;

  return {
    title: cleanupTitle(titleCandidate) || deriveStepTitle(prompt),
    prompt,
  };
}

function normalizeParsedPlan(value: unknown, originalTask: string): ParsedPlanResponse | null {
  if (!value || typeof value !== "object") {
    return null;
  }

  const record = value as Record<string, unknown>;
  const stepsSource = Array.isArray(record.steps)
    ? record.steps
    : Array.isArray(record.plan)
      ? record.plan
      : null;

  if (!stepsSource || stepsSource.length === 0) {
    return null;
  }

  const steps = stepsSource
    .map((step) => normalizePlanStep(step))
    .filter((step): step is { title: string; prompt: string } => step !== null)
    .slice(0, 8);

  if (steps.length === 0 || steps.length !== stepsSource.length) {
    return null;
  }

  const summaryCandidate =
    getFirstString(record, ["summary", "title", "goal", "description"]) ?? "";

  return {
    summary: cleanupSummary(summaryCandidate) || defaultSummary(originalTask, steps.length),
    steps,
  };
}

function tryParseStructuredPlan(content: string, originalTask: string): ParsedPlanResponse | null {
  const payload = extractJsonPayload(content);
  if (!payload) {
    return null;
  }

  const errors: import("jsonc-parser").ParseError[] = [];
  const data = parse(payload, errors, { allowTrailingComma: true });
  return errors.length ? null : normalizeParsedPlan(data, originalTask);
}

function stripListMarker(line: string): string {
  return line.replace(LIST_MARKER_REGEX, "").trim();
}

function isStepLine(line: string): boolean {
  return LIST_MARKER_REGEX.test(line);
}

function parseNaturalLanguagePlan(
  content: string,
  originalTask: string,
): ParsedPlanResponse | null {
  const normalized = stripCodeFences(content)
    .replace(/\r\n?/g, "\n")
    .replace(INLINE_STEP_BREAK_REGEX, "$1\n");

  const lines = normalized
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => line.replace(/^\[PLAN\]\s*/iu, ""));

  if (lines.length === 0) {
    return null;
  }

  const summaryLines: string[] = [];
  const stepBlocks: string[] = [];
  let currentStep: string[] = [];
  let seenStep = false;

  for (const line of lines) {
    if (isStepLine(line)) {
      seenStep = true;
      if (currentStep.length > 0) {
        stepBlocks.push(normalizeWhitespace(currentStep.join(" ")));
      }
      currentStep = [stripListMarker(line)];
      continue;
    }

    if (!seenStep) {
      summaryLines.push(line);
      continue;
    }

    currentStep.push(line);
  }

  if (currentStep.length > 0) {
    stepBlocks.push(normalizeWhitespace(currentStep.join(" ")));
  }

  const steps = stepBlocks
    .map((block) => cleanupPrompt(block))
    .filter(Boolean)
    .slice(0, 8)
    .map((prompt) => ({
      title: deriveStepTitle(prompt),
      prompt,
    }));

  if (steps.length === 0) {
    return null;
  }

  const summary = cleanupSummary(summaryLines.join(" "));

  return {
    summary: summary || defaultSummary(originalTask, steps.length),
    steps,
  };
}

function parsePlanResponse(response: LLMResponse, originalTask: string): PlanState {
  const parsed =
    tryParseStructuredPlan(response.content, originalTask) ??
    parseNaturalLanguagePlan(response.content, originalTask);

  if (!parsed || !parsed.summary || !Array.isArray(parsed.steps) || parsed.steps.length === 0) {
    throw Object.assign(new Error("Plan mode returned an incomplete plan"), {
      code: "INVALID_RESPONSE",
    });
  }

  return {
    originalTask,
    summary: parsed.summary,
    steps: parsed.steps.map((step) => ({
      title: step.title,
      prompt: step.prompt,
      status: "pending" as const,
    })),
  };
}

export function formatPlanState(plan: PlanState): string {
  const lines = [`[PLAN] ${plan.summary}`];
  for (const [index, step] of plan.steps.entries()) {
    const status = `[${step.status}]`;
    const suffix = step.error ? ` - ${step.error}` : "";
    lines.push(`${index + 1}. ${status} ${step.title}${suffix}`);
  }

  return lines.join("\n");
}

export async function executeApprovedPlan(
  plan: PlanState,
  context: RunContext,
  maxIterations: number,
): Promise<ModeRunResult> {
  let iterations = 0;
  const committed = plan.steps.flatMap((step) => step.attempts?.flatMap((a) => a.changeIds) ?? []);
  if (committed.length) await context.changes?.().checkApplied(committed);
  const save = async () => {
    try {
      await context.onPlanStateChanged?.(plan);
    } catch (error) {
      throw asFailure(error, "STATE_ERROR");
    }
    context.output?.onPlanState?.(plan);
  };
  for (const [index, step] of plan.steps.entries()) {
    if (step.status === "done") continue;
    plan.phase = "executing";
    plan.cursor = index;
    step.status = "running";
    step.error = undefined;
    const changes = context.run?.changeIds ?? [];
    const start = changes.length;
    const actions = step.attempts?.flatMap((a) => a.actions ?? []) ?? [];
    const previous = step.attempts?.flatMap((a) => a.changeIds) ?? [];
    const attempt: NonNullable<typeof step.attempts>[number] = {
      runId: context.run?.runId ?? randomUUID(),
      startedAt: new Date().toISOString(),
      changeIds: [],
    };
    step.attempts ??= [];
    step.attempts.push(attempt);
    await save();
    const confirmed = context.confirmedActions;
    step.stepId ??= randomUUID();
    context.stepId = step.stepId;
    context.confirmedActions = [...(confirmed ?? []), ...actions.map((a) => a.fingerprint)];
    context.onApplied = async (action) => {
      attempt.actions ??= [];
      attempt.actions.push(action);
      if (action.changeId) attempt.changeIds.push(action.changeId);
      await save();
    };
    const result = await runExecutionLoop(
      step.prompt +
        (previous.length ? `\n已提交变更 ${previous.join(", ")}，先核对现状，勿重做。` : ""),
      context,
      maxIterations,
    );
    context.stepId = undefined;
    context.onApplied = undefined;
    context.confirmedActions = confirmed;
    iterations += result.iterations;
    attempt.finishedAt = new Date().toISOString();
    if (context.run) attempt.changeIds = changes.slice(start);
    if (context.verificationCall) attempt.verificationCall = context.verificationCall;
    const o = result.outcome;
    if (o.kind !== "completed") {
      step.status =
        o.kind === "cancelled" ? "interrupted" : o.kind === "blocked" ? "blocked" : "failed";
      step.error = "code" in o ? `${o.code} ${o.message}` : "计划未完成";
      attempt.reason = step.error;
      plan.phase = "paused";
      await save();
      if ("message" in o)
        o.message = `第 ${index + 1}/${plan.steps.length} 步 ${step.title} · ${o.message} · 继续 / 取消`;
      return { ...result, iterations, planState: plan, assistantContent: formatPlanState(plan) };
    }
    step.status = "done";
    plan.cursor = index + 1;
    await save();
  }
  const answer = `Plan completed\n${formatPlanState(plan)}`;
  // 受协调器管理的计划必须等必要验证和清理都成功后才能提交完成状态。
  if (context.run) {
    plan.phase = "verification";
    await save();
  } else {
    context.messages.push({ role: "assistant", content: answer });
    await context.onMessagesChanged?.([...context.messages]);
    await context.onPlanStateChanged?.(undefined);
    context.output?.onAssistantMessage?.(answer);
  }
  return {
    iterations,
    reachedLimit: false,
    assistantContent: answer,
    outcome: { kind: "completed", answer },
  };
}

export class PlanModeHandler implements ModeHandler {
  readonly mode = "plan" as const;
  readonly maxIterations = 20;

  async run(input: string, context: RunContext): Promise<ModeRunResult> {
    context.messages.push({ role: "user", content: input });
    await context.onMessagesChanged?.([...context.messages]);

    context.abortSignal?.throwIfAborted();
    context.timing.iterations++;
    const response = await requestModel(context.provider, {
      messages: [...context.messages],
      systemPrompt: buildSystemPrompt(context, PLAN_SYSTEM_PROMPT),
      signal: context.abortSignal,
    });

    context.usageTracker.record(response.usage);
    const costWarning = context.costTracker?.record(response.model, response.usage);
    if (response.usage) {
      context.output?.onTokenUsage?.(response.usage);
    }
    if (costWarning) {
      context.output?.onWarning?.(costWarning);
    }

    context.abortSignal?.throwIfAborted();
    if (response.toolCalls?.length)
      throw Object.assign(new Error("计划生成阶段禁止工具调用"), { code: "INVALID_RESPONSE" });
    const prior = context.priorPlan;
    const planState = parsePlanResponse(response, prior?.originalTask ?? input);
    if (context.verify)
      planState.verify = { command: context.verify.command, cwd: context.verify.cwd };
    planState.phase = "awaiting_approval";
    planState.cursor = 0;
    planState.planId = prior?.planId ?? randomUUID();
    planState.taskId = context.run?.taskId;
    planState.revision = (prior?.revision ?? 0) + 1;
    for (const step of planState.steps) step.stepId = randomUUID();
    const formattedPlan = `${formatPlanState(planState)}\n\nEnter Y to execute, N to cancel, or provide feedback to revise the plan.`;
    context.messages.push({ role: "assistant", content: formattedPlan });
    await context.onMessagesChanged?.([...context.messages]);
    await context.onPlanStateChanged?.(planState);
    context.output?.onAssistantMessage?.(formattedPlan);

    return {
      outcome: { kind: "awaiting_plan", plan: planState },
      iterations: 1,
      reachedLimit: false,
      assistantContent: formattedPlan,
      planState,
    };
  }
}
