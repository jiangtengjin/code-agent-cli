import type { RunResult } from "../core/result.js";
import type { CostSnapshot } from "../llm/cost-tracker.js";
import type { UsageSnapshot } from "../session/usage.js";
import type { ChatMode } from "./mode.js";
import type { PlanState } from "./plan.js";
import type { LLMMessage } from "./provider.js";

export type SessionKind = "interactive" | "prompt";

export type SessionStatus =
  | "idle"
  | "running"
  | "awaiting_plan_approval"
  | "interrupted"
  | "archived";

export interface SessionSummary {
  lastRun?: RunResult;
  id: string;
  kind: SessionKind;
  title: string;
  workspaceKey: string;
  workspacePath: string;
  status: SessionStatus;
  mode: ChatMode;
  createdAt: string;
  updatedAt: string;
  lastActiveAt: string;
  turnCount: number;
  archivedAt?: string;
  parentSessionId?: string;
  latestUserPreview?: string;
  latestAssistantPreview?: string;
}

export type CallRecord = {
  callId: string;
  name: string;
  target: string;
  at: string;
  external: boolean;
  fingerprint: string;
};
export interface SessionState {
  lastSeq?: number;
  schemaVersion?: number;
  readOnly?: string;
  inFlight?: CallRecord;
  review?: CallRecord;
  confirmedActions?: string[];
  workspaceIdentity?: string;
  lastRun?: RunResult;
  activeRun?: Pick<RunResult, "taskId" | "runId">;
  sessionId: string;
  kind: SessionKind;
  mode: ChatMode;
  messages: LLMMessage[];
  pendingPlan?: PlanState;
  usage: UsageSnapshot;
  cost?: CostSnapshot;
  status: SessionStatus;
  workspaceKey: string;
  workspacePath: string;
  createdAt: string;
  updatedAt: string;
  lastActiveAt: string;
  title: string;
  archivedAt?: string;
  parentSessionId?: string;
}

export type SessionEvent = { seq?: number } & (
  | { type: "call"; createdAt: string; call?: CallRecord }
  | {
      type: "review";
      createdAt: string;
      review?: CallRecord;
      decision?: string;
      fingerprint?: string;
    }
  | {
      type: "run";
      createdAt: string;
      run: RunResult;
      final: boolean;
      usage?: UsageSnapshot;
      cost?: CostSnapshot;
    }
  | { type: "message"; createdAt: string; message: LLMMessage }
  | { type: "status"; createdAt: string; status: SessionStatus; reason?: string }
  | { type: "plan"; createdAt: string; planState: PlanState | null }
  | { type: "fork"; createdAt: string; parentSessionId: string }
  | { type: "archive"; createdAt: string }
  | { type: "clear"; createdAt: string }
  | { type: "resume"; createdAt: string; fromSessionId?: string }
);
