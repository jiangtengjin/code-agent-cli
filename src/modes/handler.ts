import type { ChangeStore } from "../checkpoints/index.js";
import type { RunOutcome, RunResult } from "../core/result.js";
import type { CostTracker } from "../llm/cost-tracker.js";
import type { LLMProvider } from "../llm/provider.js";
import type { ApprovalService } from "../permissions/approval.js";
import type { TaskTimingStats } from "../session/execution.js";
import type { UsageTracker } from "../session/usage.js";
import type { MCPServerManager } from "../tools/mcp/manager.js";
import type { ToolRegistry } from "../tools/registry.js";
import type { Config } from "../types/config.js";
import type { ChatMode } from "../types/mode.js";
import type { PlanState } from "../types/plan.js";
import type { LLMMessage, LLMToolCall, LLMUsage } from "../types/provider.js";
import type { CallRecord } from "../types/session.js";
import type { SessionStatus } from "../types/session.js";
import type { ToolResult } from "../types/tool.js";

export type ConfirmToolCall = (toolCall: LLMToolCall, preview?: string) => Promise<boolean>;

export interface RunOutput {
  onAssistantMessage?: (content: string) => void;
  onTokenUsage?: (usage: LLMUsage) => void;
  onToolPrepared?: (toolCall: LLMToolCall) => void;
  onToolStart?: (toolCall: LLMToolCall) => void;
  onToolResult?: (toolCall: LLMToolCall, result: ToolResult, elapsedMs: number) => void;
  onWarning?: (message: string) => void;
  onIteration?: (iteration: number) => void;
  onPlanState?: (plan: PlanState) => void;
}

export interface RunContext {
  provider: LLMProvider;
  toolRegistry: ToolRegistry;
  messages: LLMMessage[];
  config: Config;
  /** 覆盖 config.systemPrompt，供 agent 定制 prompt */
  systemPrompt?: string;
  usageTracker: UsageTracker;
  costTracker?: CostTracker;
  timing: TaskTimingStats;
  abortSignal: AbortSignal;
  run?: RunResult;
  managed?: boolean;
  changes?: () => ChangeStore;
  verify?: { command: string; cwd: string; preapproved: boolean };
  ruleTargets?: string[];
  requiredRules?: Set<string>;
  mcp?: () => Pick<MCPServerManager, "startAll"> & Partial<Pick<MCPServerManager, "stopAll">>;
  ruleVersions?: Map<string, string>;
  nonInteractive?: boolean;
  verificationCall?: string;
  mode?: ChatMode;
  cwd?: string;
  agentId?: string;
  priorPlan?: PlanState;
  onRunChanged?: (run: RunResult, final: boolean) => Promise<void>;
  review?: CallRecord;
  confirmedActions?: string[];
  stepId?: string;
  onApplied?: (action: { fingerprint: string; target: string; changeId?: string }) => Promise<void>;
  onCall?: (call?: CallRecord) => Promise<void>;
  release?: () => Promise<void>;
  cleanup?: () => Promise<void>;
  skipConfirm: boolean;
  approvals?: ApprovalService;
  confirmToolCall: ConfirmToolCall;
  onMessagesChanged?: (messages: LLMMessage[]) => Promise<void> | void;
  onStatusChanged?: (status: SessionStatus, reason?: string) => Promise<void> | void;
  onPlanStateChanged?: (plan?: PlanState) => Promise<void> | void;
  output?: RunOutput;
}

export interface ModeRunResult {
  iterations: number;
  outcome: RunOutcome;
  reachedLimit: boolean;
  assistantContent?: string;
  planState?: PlanState;
}

export interface ModeHandler {
  readonly mode: ChatMode;
  readonly maxIterations: number;
  run(input: string, context: RunContext): Promise<ModeRunResult>;
}
