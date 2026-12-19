import type { PlanState } from "../types/plan.js";
import { isAbortError } from "../utils/error.js";

export const exitCodes = {
  INTERNAL_ERROR: 1,
  STATE_ERROR: 1,
  CLEANUP_ERROR: 1,
  CONFIG_ERROR: 2,
  MODEL_ERROR: 3,
  INVALID_RESPONSE: 3,
  APPROVAL_REQUIRED: 4,
  USER_REJECTED: 4,
  POLICY_DENIED: 4,
  SANDBOX_UNAVAILABLE: 4,
  TOOL_ERROR: 5,
  TOOL_TIMEOUT: 5,
  ITERATION_LIMIT: 6,
  CHILD_INCOMPLETE: 6,
  VERIFY_FAILED: 7,
  CONFLICT: 8,
  EFFECT_UNKNOWN: 8,
  INTERRUPTED: 130,
  PLAN_DISCARDED: 130,
} as const;
export type Reason = keyof typeof exitCodes;
type Failure = {
  kind: "blocked" | "cancelled" | "incomplete" | "failed";
  code: Reason;
  message: string;
};
export type RunOutcome =
  | { kind: "completed"; answer: string }
  | { kind: "awaiting_plan"; plan: PlanState }
  | Failure;
export interface RunResult {
  taskId: string;
  runId: string;
  outcome: RunOutcome;
  iterations: number;
  verification: "not_requested" | "pending" | "passed" | "failed";
  changeIds: string[];
  diagnostics: Array<{ code: string; message: string; callId?: string }>;
}

export function exitCode(outcome: RunOutcome) {
  return outcome.kind === "completed"
    ? 0
    : outcome.kind === "awaiting_plan"
      ? 4
      : exitCodes[outcome.code];
}

export function failure(code: Reason, message: string = code): Failure {
  const n = exitCodes[code];
  return {
    kind:
      n === 4 || n === 8 ? "blocked" : n === 6 ? "incomplete" : n === 130 ? "cancelled" : "failed",
    code,
    message,
  };
}

export function asFailure(error: unknown, fallback: Reason, signal?: AbortSignal) {
  const code = (error as { code?: unknown })?.code;
  if (signal?.aborted || isAbortError(error)) return failure("INTERRUPTED", "当前执行已中断");
  return failure(
    typeof code === "string" && Object.hasOwn(exitCodes, code) ? (code as Reason) : fallback,
    typeof (error as Error)?.message === "string" ? (error as Error).message : String(error),
  );
}
export function describeRun(result: RunResult) {
  const o = result.outcome;
  const summary = `写入 ${result.changeIds.length} 次 · ${
    { not_requested: "未指定验证", pending: "等待验证", passed: "验证通过", failed: "验证失败" }[
      result.verification
    ]
  }`;
  if (o.kind === "completed") return summary;
  if (o.kind === "awaiting_plan") return `[APPROVAL_REQUIRED] ${o.plan.summary} · 确认计划后执行`;
  return `[${o.code}] ${o.message} · ${summary}${result.changeIds.length ? " · /diff 查看变更" : ""}`;
}
