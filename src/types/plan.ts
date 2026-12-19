export type PlanStepStatus = "pending" | "running" | "done" | "failed" | "blocked" | "interrupted";

export interface PlanStep {
  stepId?: string;
  attempts?: Array<{
    runId: string;
    startedAt: string;
    finishedAt?: string;
    reason?: string;
    changeIds: string[];
    actions?: Array<{ fingerprint: string; changeId?: string; target: string }>;
    verificationCall?: string;
  }>;
  title: string;
  prompt: string;
  status: PlanStepStatus;
  error?: string;
}

export interface PlanState {
  verify?: { command: string; cwd: string };
  taskId?: string;
  planId?: string;
  revision?: number;
  phase?: "awaiting_approval" | "executing" | "paused" | "verification";
  cursor?: number;
  originalTask: string;
  summary: string;
  steps: PlanStep[];
}
