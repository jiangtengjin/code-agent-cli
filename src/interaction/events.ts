import type { CostSnapshot } from "../llm/cost-tracker.js";
import type { UsageSnapshot } from "../session/usage.js";
import type { Config } from "../types/config.js";
import type { ChatMode } from "../types/mode.js";
import type { LLMMessage } from "../types/provider.js";
import type { SessionSummary } from "../types/session.js";
import type { ToolCall, ToolResult } from "../types/tool.js";

export type ApprovalRiskLevel = "low" | "medium" | "high";
export type ApprovalResolution =
  | "approved"
  | "approved_once"
  | "approved_similar"
  | "rejected"
  | "cancelled";

export interface ApprovalRequest {
  id: string;
  toolCall: ToolCall;
  title: string;
  summary: string;
  risk: ApprovalRiskLevel;
  workingDirectory?: string;
  diff?: string;
}

export type InteractionTaskStatus =
  | "pending"
  | "running"
  | "awaiting_approval"
  | "blocked"
  | "cancelled"
  | "incomplete"
  | "completed"
  | "failed";

export interface InteractionTaskSnapshot {
  id: string;
  title: string;
  status: InteractionTaskStatus;
  mode?: ChatMode;
  detail?: string;
}

export interface ReviewFinding {
  id: string;
  severity: "low" | "medium" | "high";
  title: string;
  summary: string;
  filePath?: string;
  line?: number;
}

export interface ResumeCatalogItem {
  id: string;
  title: string;
  mode: ChatMode;
  status: SessionSummary["status"];
  updatedAt: string;
  workspacePath: string;
}

export interface ResumeCatalogSnapshot {
  items: ResumeCatalogItem[];
}

export type ConfigValidationStatus = "idle" | "validating" | "valid" | "invalid";

export interface ConfigValidationIssue {
  path: string;
  message: string;
  severity: "warning" | "error";
}

export interface ConfigValidationSnapshot {
  status: ConfigValidationStatus;
  issues: ConfigValidationIssue[];
}

export interface ConfigSnapshot {
  filePath: string;
  config: Config;
  dirty: boolean;
  diff?: string;
  updatedAt: string;
}

/**
 * 运行时用量快照。
 *
 * `/status` 面板要在不打断对话的前提下回答「用了多少 token、花了多少钱、
 * 现在跑在哪个模型上」，所以把这三者合成一个事件推给 Shell。
 */
export interface RuntimeUsageSnapshot {
  trust?: string;
  modelName: string;
  usage: UsageSnapshot;
  cost?: CostSnapshot;
}

export type MCPHealthStatus = "starting" | "healthy" | "degraded" | "stopped" | "failed";

export interface MCPHealthSnapshot {
  serverName: string;
  status: MCPHealthStatus;
  toolCount: number;
  message?: string;
}

/**
 * 事件的 agent 归属。
 *
 * 缺省（全部字段为 undefined）表示事件来自主 agent。子 agent 的事件带上自己的
 * agentId，消费端据此决定是否渲染进主时间线、以及 session 变更是否该重置 UI。
 *
 * 本期串行执行，归属信息用不上排序；但字段必须此时就位——事后补要动所有 emit
 * 点，成本差一个数量级。
 */
export interface InteractionAgentScope {
  ownerSessionId?: string;
  runId?: string;
  seq?: number;
  /** 子 agent 的运行实例 id，主 agent 事件不带 */
  agentId?: string;
  /** 派生该子 agent 的父级 id，顶层子 agent 不带 */
  parentAgentId?: string;
  /** agent 定义名，用于 UI 展示 */
  agentName?: string;
}

/** 判断事件是否来自主 agent */
export function isMainAgentEvent(event: { agentId?: string }): boolean {
  return event.agentId === undefined;
}

export type InteractionEvent = InteractionAgentScope &
  (
    | {
        type: "message.added";
        createdAt: string;
        message: LLMMessage;
      }
    | {
        type: "tool.prepared";
        createdAt: string;
        toolCall: ToolCall;
      }
    | { type: "run.warning"; createdAt: string; message: string }
    | {
        type: "tool.started";
        createdAt: string;
        toolCall: ToolCall;
        requiresApproval: boolean;
      }
    | {
        type: "tool.finished";
        createdAt: string;
        toolCall: ToolCall;
        result: ToolResult;
      }
    | {
        type: "approval.requested";
        createdAt: string;
        request: ApprovalRequest;
      }
    | {
        type: "approval.resolved";
        createdAt: string;
        requestId: string;
        resolution: ApprovalResolution;
        reason?: string;
      }
    | {
        type: "task.updated";
        createdAt: string;
        task: InteractionTaskSnapshot;
      }
    | {
        type: "session.changed";
        createdAt: string;
        summary: SessionSummary;
      }
    | {
        type: "resume.loaded";
        createdAt: string;
        sessionId: string;
        resumedFromInterrupted: boolean;
        forkedFromSessionId?: string;
      }
    | {
        type: "resume.catalog.updated";
        createdAt: string;
        catalog: ResumeCatalogSnapshot;
      }
    | {
        type: "review.findings.ready";
        createdAt: string;
        findings: ReviewFinding[];
      }
    | {
        type: "config.snapshot.updated";
        createdAt: string;
        snapshot: ConfigSnapshot;
      }
    | {
        type: "config.validation.updated";
        createdAt: string;
        validation: ConfigValidationSnapshot;
      }
    | {
        type: "mcp.health.updated";
        createdAt: string;
        servers: MCPHealthSnapshot[];
      }
    | {
        type: "runtime.usage.updated";
        createdAt: string;
        runtime: RuntimeUsageSnapshot;
      }
  );

export type InteractionEventType = InteractionEvent["type"];

export type InteractionEventOfType<TType extends InteractionEventType> = Extract<
  InteractionEvent,
  { type: TType }
>;

export function createInteractionEvent<TType extends InteractionEventType>(
  type: TType,
  payload: Omit<InteractionEventOfType<TType>, "type" | "createdAt">,
  createdAt = new Date().toISOString(),
): InteractionEventOfType<TType> {
  return {
    type,
    createdAt,
    ...payload,
  } as InteractionEventOfType<TType>;
}
