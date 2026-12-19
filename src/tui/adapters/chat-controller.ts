import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { loadAgentDefinitions } from "../../agents/loader.js";
import { createSpawnAgentTool } from "../../agents/spawn.js";
import { getGlobalConfigPath, loadConfigFile, writeConfigFile } from "../../config/manager.js";
import { refreshWorkspaceConfig } from "../../config/resolver.js";
import { executeLocal, isLocal, trustStatus } from "../../core/local.js";
import { type RunResult, asFailure, describeRun } from "../../core/result.js";
import { coordinateRun, newRun } from "../../core/run.js";
import { InteractionEventBridge } from "../../interaction/bridge.js";
import { InteractionEventEmitter } from "../../interaction/emitter.js";
import type {
  ConfigValidationIssue,
  ConfigValidationSnapshot,
  ReviewFinding,
} from "../../interaction/events.js";
import { createTrackedMessagesHandler, toToolCall } from "../../interaction/runtime.js";
import { CostTracker } from "../../llm/cost-tracker.js";
import type { LLMProvider } from "../../llm/provider.js";
import { createProviderFromConfig } from "../../llm/registry.js";
import type { RunContext } from "../../modes/handler.js";
import { ModeRouter } from "../../modes/router.js";
import { ApprovalService } from "../../permissions/approval.js";
import { resolveTrust } from "../../permissions/trust.js";
import { createTaskTiming } from "../../session/execution.js";
import { SessionPersistence } from "../../session/persistence.js";
import {
  createSessionState,
  createSessionSummary,
  forkSessionState,
} from "../../session/runtime.js";
import { SessionStore } from "../../session/store.js";
import { UsageTracker } from "../../session/usage.js";
import { type WorkspaceInfo, resolveWorkspace } from "../../session/workspace.js";
import { createDefaultToolRegistry } from "../../tools/built-in/index.js";
import { MCPServerManager } from "../../tools/mcp/manager.js";
import type { ToolRegistry } from "../../tools/registry.js";
import type { AgentDefinition } from "../../types/agent.js";
import type { Config } from "../../types/config.js";
import type { ChatMode } from "../../types/mode.js";
import type { PlanState } from "../../types/plan.js";
import type { LLMMessage, LLMToolCall } from "../../types/provider.js";
import type { SessionState, SessionStatus, SessionSummary } from "../../types/session.js";
import type { ToolResult } from "../../types/tool.js";
import { redact, redactText } from "../../utils/redact.js";
import { findShellCommand, resolveSceneQuery } from "../shell/router.js";
import type { TUIScene } from "../types.js";

export interface TUIChatControllerInitializeOptions {
  initialScene?: TUIScene;
  startOptions?: {
    continueLast?: boolean;
    resumeLast?: boolean;
    resumeAll?: boolean;
    resumeQuery?: string;
    resumePicker?: boolean;
    resumeFork?: boolean;
    plainUi?: boolean;
    noAltScreen?: boolean;
    initialScene?: TUIScene;
  };
}

type TUIChatControllerStartOptions = NonNullable<
  TUIChatControllerInitializeOptions["startOptions"]
>;

export interface TUICommandResult {
  handled: boolean;
  note?: string;
  navigateTo?: TUIScene;
}

export interface TUIChatController {
  initialize(options?: TUIChatControllerInitializeOptions): Promise<void>;
  submitTask(input: string): Promise<TUIChatSubmitResult>;
  executeCommand(input: string): Promise<TUICommandResult>;
  interrupt?(): "cancel" | "exit" | "force";
  dispose(): void | Promise<void>;
}

export interface TUIChatSubmitResult {
  taskId: string;
  status: "completed" | "awaiting_approval" | "failed" | "blocked" | "cancelled" | "incomplete";
  outcome: RunResult["outcome"];
  detail?: string;
}

type ChatPersistence = Pick<
  SessionPersistence,
  "initialize" | "updateStatus" | "handleMessagesChanged" | "handlePlanStateChanged"
> &
  Partial<
    Pick<
      SessionPersistence,
      | "hydrate"
      | "recordRun"
      | "getChanges"
      | "checkpointSession"
      | "recordCall"
      | "release"
      | "reviewRequired"
      | "confirmedActions"
      | "decideReview"
    >
  >;

type ReviewScanner = () => Promise<ReviewFinding[]>;

export interface TUIChatControllerDependencies {
  eventEmitter?: InteractionEventEmitter;
  provider?: LLMProvider;
  toolRegistry?: ToolRegistry;
  /** 注入 agent 定义，省略时从磁盘加载 */
  agentDefinitions?: AgentDefinition[];
  modeRouter?: Pick<ModeRouter, "getHandler">;
  persistence?: ChatPersistence;
  resolveWorkspace?: (cwd: string) => Promise<WorkspaceInfo>;
  usageTracker?: UsageTracker;
  costTracker?: CostTracker;
  cwd?: string;
  now?: () => string;
  createTaskId?: () => string;
  createSessionId?: () => string;
  mcpManager?: Pick<MCPServerManager, "startAll"> & Partial<Pick<MCPServerManager, "stopAll">>;
  sessionsStorePath?: string;
  configPath?: string;
  reviewScanner?: ReviewScanner;
}

const MODE_NAMES: ChatMode[] = ["normal", "auto", "plan", "edit"];

function tokenizeCommand(input: string): string[] {
  const tokens: string[] = [];
  const matcher = /"([^"]*)"|'([^']*)'|(\S+)/gu;

  for (const match of input.matchAll(matcher)) {
    tokens.push(match[1] ?? match[2] ?? match[3] ?? "");
  }

  return tokens;
}

function cloneConfig(config: Config): Config {
  return structuredClone(config);
}

function parseCommandValue(rawValue: string): unknown {
  if (rawValue === "true") {
    return true;
  }
  if (rawValue === "false") {
    return false;
  }
  if (rawValue === "null") {
    return null;
  }
  if (/^-?\d+(?:\.\d+)?$/u.test(rawValue)) {
    return Number(rawValue);
  }
  if (
    (rawValue.startsWith("{") && rawValue.endsWith("}")) ||
    (rawValue.startsWith("[") && rawValue.endsWith("]"))
  ) {
    try {
      return JSON.parse(rawValue);
    } catch {
      return rawValue;
    }
  }

  return rawValue;
}

function setConfigValue(config: Config, path: string, value: unknown): void {
  const segments = path
    .split(".")
    .map((segment) => segment.trim())
    .filter(Boolean);

  if (
    segments.some((name) => ["constructor", "__proto__", "prototype"].includes(name)) ||
    segments.join(".") !== path
  )
    throw new Error("非法配置字段");
  if (segments.length === 0) {
    throw new Error("Config path cannot be empty.");
  }

  let cursor = config as Record<string, unknown>;
  for (const segment of segments.slice(0, -1)) {
    const nextValue = cursor[segment];
    if (typeof nextValue !== "object" || nextValue === null || Array.isArray(nextValue)) {
      cursor[segment] = {};
    }
    cursor = cursor[segment] as Record<string, unknown>;
  }

  cursor[segments[segments.length - 1]] = value;
}

function createConfigDiff(previousConfig: Config, nextConfig: Config): string | undefined {
  const previousText = JSON.stringify(previousConfig, null, 2);
  const nextText = JSON.stringify(nextConfig, null, 2);
  if (previousText === nextText) {
    return undefined;
  }

  const previousLines = previousText.split("\n");
  const nextLines = nextText.split("\n");
  const maxLineCount = Math.max(previousLines.length, nextLines.length);
  const diffLines: string[] = [];

  for (let index = 0; index < maxLineCount; index += 1) {
    const previousLine = previousLines[index];
    const nextLine = nextLines[index];
    if (previousLine === nextLine) {
      continue;
    }

    if (previousLine !== undefined) {
      diffLines.push(`-${previousLine}`);
    }
    if (nextLine !== undefined) {
      diffLines.push(`+${nextLine}`);
    }
  }

  return diffLines.join("\n");
}

function validateConfigSnapshot(config: Config): ConfigValidationSnapshot {
  const issues: ConfigValidationIssue[] = [];

  if (!config.model?.provider) {
    issues.push({
      path: "model.provider",
      message: "Provider is required.",
      severity: "error",
    });
  }

  if (!config.model?.model) {
    issues.push({
      path: "model.model",
      message: "Model is required.",
      severity: "error",
    });
  }

  return {
    status: issues.length > 0 ? "invalid" : "valid",
    issues,
  };
}

function mapSessionToResumeItem(session: SessionSummary) {
  return {
    id: session.id,
    title: session.title,
    mode: session.mode,
    status: session.status,
    updatedAt: session.updatedAt,
    workspacePath: session.workspacePath,
  };
}

function normalizeInterruptedSession(session: SessionState): {
  session: SessionState;
  resumedFromInterrupted: boolean;
} {
  if (session.status !== "interrupted") {
    return {
      session,
      resumedFromInterrupted: false,
    };
  }

  const normalized = structuredClone(session);
  normalized.status = "idle";

  if (normalized.pendingPlan) {
    for (const step of normalized.pendingPlan.steps) {
      if (step.status === "running") {
        step.status = "pending";
        step.error = undefined;
      }
    }
  }

  return {
    session: normalized,
    resumedFromInterrupted: true,
  };
}

class DefaultTUIChatController implements TUIChatController {
  private readonly emitter: InteractionEventEmitter;
  private readonly interaction: InteractionEventBridge;
  private readonly usageTracker: UsageTracker;
  private readonly costTracker: CostTracker;
  private readonly modeRouter: Pick<ModeRouter, "getHandler">;
  private readonly resolveWorkspaceForCwd: (cwd: string) => Promise<WorkspaceInfo>;
  private readonly now: () => string;
  private readonly createTaskId: () => string;
  private readonly createSessionId: () => string;
  private readonly cwd: string;
  private readonly persistence: ChatPersistence;
  private readonly trackedMessages;
  private readonly sessionsStorePath?: string;
  private readonly configPath: string;
  private readonly reviewScanner: ReviewScanner;

  private provider?: LLMProvider;
  private toolRegistry?: ToolRegistry;
  private mcpManager?: Pick<MCPServerManager, "startAll"> &
    Partial<Pick<MCPServerManager, "stopAll">>;
  private sessionStore?: SessionStore;
  private initialized?: Promise<void>;
  private runtimeSession?: SessionState;
  private lastSessionDigest?: string;
  private lastRuntimeDigest?: string;
  private abort?: AbortController;
  private activeSubmission?: Promise<TUIChatSubmitResult>;
  private messages: LLMMessage[] = [];
  private pendingPlan?: PlanState;
  private status: SessionStatus = "idle";
  private mode: ChatMode;
  private readonly approvals: ApprovalService;
  private closing?: Promise<void>;
  private activeTask?: {
    id: string;
    title: string;
  };
  /** 当前任务的运行上下文，供 spawn_agent 派生子级时读取父级依赖 */
  private activeRunContext?: RunContext;
  /** 子 agent 运行实例 id → 定义名，用于 task 行标题 */
  private readonly subAgentTitles = new Map<string, string>();
  private originalConfig?: string;
  private savedConfig?: Config;
  private draftConfig?: Config;

  constructor(
    private readonly config: Config,
    private readonly dependencies: TUIChatControllerDependencies = {},
  ) {
    this.emitter = dependencies.eventEmitter ?? new InteractionEventEmitter();
    this.now = dependencies.now ?? (() => new Date().toISOString());
    this.interaction = new InteractionEventBridge(this.emitter, () => this.now());
    this.usageTracker = dependencies.usageTracker ?? new UsageTracker();
    this.costTracker = dependencies.costTracker ?? new CostTracker(config.costGuard);
    this.modeRouter = dependencies.modeRouter ?? new ModeRouter();
    this.resolveWorkspaceForCwd = dependencies.resolveWorkspace ?? resolveWorkspace;
    this.createTaskId = dependencies.createTaskId ?? randomUUID;
    this.createSessionId = dependencies.createSessionId ?? randomUUID;
    this.cwd = dependencies.cwd ?? process.cwd();
    this.approvals = new ApprovalService(this.interaction, this.cwd);
    this.mode = (config.mode as ChatMode) ?? "normal";
    this.sessionsStorePath = dependencies.sessionsStorePath ?? config.sessions?.storePath;
    this.configPath = dependencies.configPath ?? getGlobalConfigPath();
    this.reviewScanner = dependencies.reviewScanner ?? (async () => []);
    this.persistence =
      dependencies.persistence ??
      new SessionPersistence({
        enabled: config.sessions?.enabled !== false,
        storePath: this.sessionsStorePath,
        kind: "interactive",
        onSessionChange: () => this.approvals.clearSession(),
        cwd: this.cwd,
        usageTracker: this.usageTracker,
        costTracker: this.costTracker,
        getMode: () => this.mode,
        getMessages: () => this.messages,
        getPendingPlan: () => this.pendingPlan,
      });
    this.trackedMessages = createTrackedMessagesHandler(
      this.interaction,
      (nextMessages) => this.persistence.handleMessagesChanged(nextMessages),
      this.messages.length,
    );
  }

  async initialize(options: TUIChatControllerInitializeOptions = {}): Promise<void> {
    await this.ensureInitialized();
    this.emitRuntimeUsage();

    if (options.startOptions?.continueLast || options.startOptions?.resumeLast) {
      await this.restoreLatestSession(options.startOptions);
    } else if (typeof options.startOptions?.resumeQuery === "string") {
      await this.restoreSessionByQuery(options.startOptions.resumeQuery, options.startOptions);
    }

    if (options.initialScene === "resume" || options.startOptions?.resumePicker) {
      await this.refreshResumeCatalog(options.startOptions);
    }

    if (options.initialScene === "settings" || options.initialScene === "mcp") {
      await this.loadConfigSnapshot();
    }
  }

  async submitTask(input: string): Promise<TUIChatSubmitResult> {
    const trimmed = input.trim();
    if (!trimmed) {
      throw new Error("Cannot submit an empty task.");
    }

    if (this.closing) throw new Error("已退出");
    if (this.abort || this.activeSubmission || this.approvals.size) {
      throw new Error("A task is already running in the TUI shell.");
    }

    const taskId = this.pendingPlan?.taskId ?? this.createTaskId();
    this.abort = new AbortController();
    const run = newRun(taskId);
    const submission = this.ensureInitialized()
      .then(() => this.ensureRuntimeSession())
      .then((session) =>
        this.emitter.duringRun(session.sessionId, run.runId, () =>
          this.runTask(taskId, trimmed, run),
        ),
      )
      .finally(() => {
        this.activeSubmission = undefined;
        this.abort = undefined;
        this.activeTask = undefined;
      });
    this.activeSubmission = submission;
    return submission;
  }

  async executeCommand(input: string): Promise<TUICommandResult> {
    const trimmed = input.trim();
    if (!trimmed.startsWith("/")) {
      return { handled: false };
    }

    await this.ensureInitialized();

    const tokens = tokenizeCommand(trimmed.slice(1));
    const command = tokens[0]?.toLowerCase();
    const args = tokens.slice(1);

    // 别名归一（/config -> settings、/task -> tasks 等）由路由目录统一维护，
    // 这里只处理归一后的规范名，避免两处各记一份别名表。
    const canonical = command ? (findShellCommand(command)?.name ?? command) : command;

    const revoke = (canonical === "permissions" || canonical === "trust") && args[0] === "revoke";
    if (revoke && this.abort) {
      this.abort.abort();
      this.approvals.cancel();
    }
    if (
      !revoke &&
      (this.abort || this.activeSubmission || this.approvals.size) &&
      ![
        "goto",
        "approve",
        "reject",
        "tasks",
        "approvals",
        "cancel",
        "diff",
        "rules",
        "mcp",
      ].includes(canonical ?? "")
    )
      return { handled: true, note: "任务执行中，请先完成或取消" };
    if (isLocal(trimmed) && canonical !== "cancel") {
      const abort = new AbortController();
      const readOnly = revoke || ["rules", "diff"].includes(canonical ?? "");
      if (!readOnly) this.abort = abort;
      try {
        if (["checkpoint", "init"].includes(canonical ?? "")) await this.ensureRuntimeSession();
        const note = await executeLocal(trimmed, {
          cwd: this.cwd,
          approvals: this.approvals,
          signal: abort.signal,
          interactive: true,
          persistence: this.persistence,
          reset: () => this.syncTrust(true),
        });
        this.emitRuntimeUsage();
        return { handled: true, note };
      } catch (error) {
        return { handled: true, note: (error as Error).message ?? String(error) };
      } finally {
        if (this.abort === abort) this.abort = undefined;
      }
    }
    switch (canonical) {
      case "cancel":
        this.interrupt();
        return { handled: true, note: "已请求中断" };
      case "goto":
        return this.runGotoCommand(args);
      case "approve":
      case "reject":
        if (args.length > (canonical === "approve" ? 2 : 1))
          return { handled: true, note: "审批参数有误" };
        return {
          handled: true,
          note: this.approvals.resolve(canonical === "approve", args[0], args[1], (call) => {
            if (this.activeRunContext) this.activeRunContext.verificationCall = call.id;
          }),
        };
      case "resume":
        if (args.length === 0) {
          await this.refreshResumeCatalog();
          return {
            handled: true,
            navigateTo: "resume",
            note: "resume catalog refreshed",
          };
        }
        await this.restoreSessionByQuery(args.join(" "));
        return {
          handled: true,
          navigateTo: "chat",
        };
      case "review":
        return this.runReviewCommand();
      case "settings":
        return this.runConfigCommand(args);
      case "mode":
        return this.runModeCommand(args);
      case "tasks":
        return { handled: true, navigateTo: "tasks" };
      case "approvals":
        return { handled: true, navigateTo: "approvals" };
      case "mcp":
        return { handled: true, navigateTo: "mcp" };
      default:
        return {
          handled: false,
          note: `unknown command: /${command ?? ""}`,
        };
    }
  }

  interrupt(): "exit" | "force" | "cancel" {
    if (!this.abort) return "exit";
    if (this.abort.signal.aborted) return "force";
    this.abort.abort();
    this.approvals.cancel();
    return "cancel";
  }
  dispose() {
    this.closing ??= (async () => {
      this.abort?.abort();
      this.approvals.cancel();
      this.approvals.clearSession();
      try {
        await this.activeSubmission;
      } finally {
        await this.mcpManager?.stopAll?.();
      }
    })();
    return this.closing;
  }
  private async syncTrust(force = false) {
    if (!(await refreshWorkspaceConfig(this.config)) && !force) return;
    await this.mcpManager?.stopAll?.();
    this.approvals.clearSession();
    this.provider = undefined;
    this.mcpManager = undefined;
    this.toolRegistry = undefined;
  }
  private async runTask(
    taskId: string,
    input: string,
    run: RunResult,
  ): Promise<TUIChatSubmitResult> {
    const title = this.pendingPlan?.originalTask ?? input;
    this.activeTask = {
      id: taskId,
      title,
    };

    this.interaction.taskUpdated({
      id: taskId,
      title,
      status: "running",
      mode: this.mode,
    });

    let provider: LLMProvider;
    try {
      await this.syncTrust();
      provider = this.getProvider();
    } catch (error) {
      const outcome = asFailure(error, "CONFIG_ERROR", this.abort?.signal);
      const detail = redactText(outcome.message);
      this.interaction.taskUpdated({
        id: taskId,
        title,
        status: outcome.kind,
        mode: this.mode,
        detail,
      });
      return { taskId, status: outcome.kind, detail, outcome };
    }
    const handler = this.modeRouter.getHandler(this.mode);

    const abort = this.abort;
    if (!abort) throw new Error("任务未启动");
    const runContext: RunContext = {
      run,
      cwd: this.cwd,
      abortSignal: abort.signal,
      managed: !this.dependencies.toolRegistry,
      changes: this.persistence.getChanges?.bind(this.persistence),
      release: () => this.persistence.release?.() ?? Promise.resolve(),
      onCall: (call) => this.persistence.recordCall?.(call) ?? Promise.resolve(),
      onRunChanged: async (r, final) => {
        if (final && this.runtimeSession) {
          this.runtimeSession.lastRun = structuredClone(r);
          this.emitSessionSummary();
        }
        await this.persistence.recordRun?.(r, final);
      },
      provider,
      toolRegistry: this.getToolRegistry(),
      messages: this.messages,
      config: this.config,
      approvals: this.approvals,
      review: this.persistence.reviewRequired?.(),
      confirmedActions: this.persistence.confirmedActions?.(),
      mcp: () => this.getMCPManager(),
      usageTracker: this.usageTracker,
      costTracker: this.costTracker,
      timing: createTaskTiming(),
      skipConfirm: false,
      confirmToolCall: (call, preview) => this.confirmToolCall(call, abort.signal, preview),
      onMessagesChanged: async (nextMessages: LLMMessage[]) => {
        this.messages = [...nextMessages];
        await this.trackedMessages.handleMessagesChanged(this.messages);
        this.emitSessionSummary();
      },
      onPlanStateChanged: async (plan?: PlanState) => {
        this.pendingPlan = plan;
        await this.persistence.handlePlanStateChanged(plan);
        this.emitSessionSummary();
      },
      onStatusChanged: async (status: SessionStatus, reason?: string) => {
        await this.updateStatus(status, reason);
      },
      output: {
        onToolPrepared: (call) => this.interaction.toolPrepared(call),
        onToolStart: (toolCall: LLMToolCall) => {
          this.interaction.toolStarted(
            toToolCall(toolCall),
            Boolean(this.getToolRegistry().get(toolCall.name)?.requiresConfirm),
          );
        },
        onToolResult: (toolCall: LLMToolCall, result: ToolResult) => {
          this.interaction.toolFinished(toToolCall(toolCall), result);
        },
        onWarning: (message: string) => {
          this.interaction.warning(message);
          run.diagnostics.push({ code: "WARNING", message });
        },
      },
    };

    this.activeRunContext = runContext;

    try {
      const result = await coordinateRun(input, handler, runContext, this.pendingPlan);
      const status =
        result.outcome.kind === "awaiting_plan" ? "awaiting_approval" : result.outcome.kind;
      const detail = describeRun(result);
      this.interaction.taskUpdated({ id: taskId, title, status, mode: this.mode, detail });
      return { taskId, status, detail, outcome: result.outcome };
    } finally {
      // 任务结束后不再允许派生子 agent
      this.activeRunContext = undefined;
      this.subAgentTitles.clear();
    }
  }

  private async confirmToolCall(call: LLMToolCall, signal: AbortSignal, preview?: string) {
    const task = this.activeTask;
    if (task)
      this.interaction.taskUpdated({
        ...task,
        mode: this.mode,
        status: "awaiting_approval",
        detail: `待审批 ${call.name}`,
      });
    const approved = await this.approvals.ask(call, signal, preview);
    if (task && approved)
      this.interaction.taskUpdated({ ...task, mode: this.mode, status: "running" });
    return approved;
  }
  private async runReviewCommand(): Promise<TUICommandResult> {
    const findings = await this.reviewScanner();
    this.interaction.reviewFindingsReady(findings);
    return {
      handled: true,
      navigateTo: "review",
      note: `review findings: ${findings.length}`,
    };
  }

  private async runConfigCommand(args: string[]): Promise<TUICommandResult> {
    if (this.draftConfig === undefined || this.savedConfig === undefined) {
      await this.loadConfigSnapshot();
    }

    const action = args[0]?.toLowerCase();
    if (!action) {
      return {
        handled: true,
        navigateTo: "settings",
        note: "config draft loaded",
      };
    }

    if (action === "mcp") {
      return {
        handled: true,
        navigateTo: "mcp",
        note: "navigated to mcp settings",
      };
    }

    if (action === "save") {
      if (!this.draftConfig) {
        throw new Error("Config snapshot is not loaded.");
      }

      writeConfigFile(this.configPath, this.draftConfig, this.originalConfig);
      await this.loadConfigSnapshot();
      return {
        handled: true,
        note: "config saved",
        navigateTo: "settings",
      };
    }

    if (action === "set") {
      const path = args[1];
      if (!path) {
        throw new Error("Config path is required.");
      }
      if (args.length < 3) {
        throw new Error("Config value is required.");
      }

      const rawValue = args.slice(2).join(" ");
      if (!this.draftConfig) {
        throw new Error("Config snapshot is not loaded.");
      }

      const nextConfig = cloneConfig(this.draftConfig);
      setConfigValue(nextConfig, path, parseCommandValue(rawValue));
      this.draftConfig = nextConfig;
      this.publishConfigState();
      return {
        handled: true,
        note: `config updated: ${path}`,
        navigateTo: "settings",
      };
    }

    if (action === "reload") {
      await this.loadConfigSnapshot();
      return {
        handled: true,
        note: "config reloaded",
        navigateTo: "settings",
      };
    }

    return {
      handled: false,
      note: `unknown config command: ${action}`,
    };
  }

  private async runModeCommand(args: string[]): Promise<TUICommandResult> {
    const nextMode = args[0] as ChatMode | undefined;
    if (!nextMode) {
      return {
        handled: true,
        note: `mode: ${this.mode}`,
      };
    }

    if (!MODE_NAMES.includes(nextMode)) {
      throw new Error(`Unknown mode: ${nextMode}`);
    }

    if (this.pendingPlan) throw new Error("请先继续或取消未完成计划");
    this.mode = nextMode;
    this.emitSessionSummary();
    return {
      handled: true,
      navigateTo: "chat",
      note: `mode: ${this.mode}`,
    };
  }

  private async runGotoCommand(args: string[]): Promise<TUICommandResult> {
    const targetScene = args[0]?.toLowerCase();
    if (!targetScene) {
      throw new Error("Scene name is required.");
    }

    // 场景解析与别名统一由路由目录负责：先按场景名/前缀解析，
    // 再回退到命令别名（`/goto config` -> settings）。
    const scene = resolveSceneQuery(targetScene) ?? findShellCommand(targetScene)?.scene;
    if (!scene) {
      return {
        handled: false,
        note: `unknown scene: ${targetScene}`,
      };
    }

    // 特殊处理 resume 场景，需要刷新目录
    if (scene === "resume") {
      await this.refreshResumeCatalog();
      return {
        handled: true,
        navigateTo: "resume",
        note: `navigated to ${scene}`,
      };
    }

    return {
      handled: true,
      navigateTo: scene,
      note: `navigated to ${scene}`,
    };
  }

  private async refreshResumeCatalog(
    startOptions: TUIChatControllerStartOptions = {},
  ): Promise<void> {
    const sessionStore = this.getSessionStore();
    if (!sessionStore) {
      this.interaction.resumeCatalogUpdated({
        items: [],
      });
      return;
    }

    const workspace = await this.getWorkspaceInfo();
    const sessions = await sessionStore.listSessions({
      workspaceKey: startOptions.resumeAll ? undefined : workspace.key,
      kind: this.config.sessions?.includePromptSessions ? undefined : "interactive",
    });
    this.interaction.resumeCatalogUpdated({
      items: sessions.map((session) => mapSessionToResumeItem(session)),
    });
  }

  private async restoreLatestSession(
    startOptions: TUIChatControllerStartOptions = {},
  ): Promise<void> {
    const sessionStore = this.getSessionStore();
    if (!sessionStore) {
      return;
    }

    const workspace = await this.getWorkspaceInfo();
    const summary = await sessionStore.findLatestSession({
      workspaceKey: workspace.key,
      kind: this.config.sessions?.includePromptSessions ? undefined : "interactive",
      includeAllWorkspaces: Boolean(startOptions.resumeAll),
    });
    if (!summary) {
      return;
    }

    await this.restoreSessionSummary(summary, startOptions);
  }

  private async restoreSessionByQuery(
    query: string,
    startOptions: TUIChatControllerStartOptions = {},
  ): Promise<void> {
    const normalizedQuery = query.trim();
    if (!normalizedQuery) {
      throw new Error("Resume query cannot be empty.");
    }

    const sessionStore = this.getSessionStore();
    if (!sessionStore) {
      throw new Error("Session persistence is not configured.");
    }

    const workspace = await this.getWorkspaceInfo();
    const summary = await sessionStore.findSessionByQuery(normalizedQuery, {
      workspaceKey: workspace.key,
      kind: this.config.sessions?.includePromptSessions ? undefined : "interactive",
      includeAllWorkspaces: Boolean(startOptions.resumeAll),
    });
    if (!summary) {
      throw new Error(`Session not found: ${normalizedQuery}`);
    }

    await this.restoreSessionSummary(summary, startOptions);
  }

  private async restoreSessionSummary(
    summary: SessionSummary,
    startOptions: TUIChatControllerStartOptions = {},
  ): Promise<void> {
    const sessionStore = this.getSessionStore();
    const loadedSession = await sessionStore?.loadSession(summary.id);
    if (!loadedSession || !sessionStore) {
      throw new Error(`Session not found: ${summary.id}`);
    }

    const normalized = normalizeInterruptedSession(loadedSession);
    const restoredSession = startOptions.resumeFork
      ? await this.forkLoadedSession(sessionStore, normalized.session)
      : normalized.session;

    this.runtimeSession = structuredClone(restoredSession);
    this.messages = [...restoredSession.messages];
    this.pendingPlan = restoredSession.pendingPlan;
    this.status = restoredSession.status;
    this.mode = restoredSession.mode;
    this.usageTracker.restore(restoredSession.usage);
    this.costTracker.restore(restoredSession.cost);
    this.persistence.hydrate?.(this.runtimeSession);
    this.lastSessionDigest = undefined;
    this.emitSessionSummary();
    for (const message of this.messages) {
      this.interaction.messageAdded(message);
    }
    this.trackedMessages.setTrackedCount(this.messages.length);
    if (restoredSession.review) {
      const call = restoredSession.review;
      this.interaction.messageAdded({
        role: "assistant",
        content: `待核对 ${call.name} ${call.at} ${call.target} /reconcile ${call.callId} applied|not-applied`,
      });
    }
    const last = restoredSession.lastRun;
    if (last) {
      const status =
        last.outcome.kind === "awaiting_plan" ? "awaiting_approval" : last.outcome.kind;
      this.interaction.taskUpdated({
        id: last.taskId,
        title: restoredSession.title,
        status,
        mode: this.mode,
        detail: describeRun(last),
      });
    }
    if (
      restoredSession.workspaceIdentity &&
      restoredSession.workspaceIdentity === resolveTrust(this.cwd).identity
    ) {
      const lines = await this.persistence.getChanges?.().reconcile();
      if (lines?.length)
        this.interaction.messageAdded({ role: "assistant", content: lines.join("\n") });
    }
    this.interaction.resumeLoaded(restoredSession.sessionId, {
      resumedFromInterrupted: normalized.resumedFromInterrupted,
      forkedFromSessionId: restoredSession.parentSessionId,
    });
  }

  private async forkLoadedSession(
    sessionStore: SessionStore,
    source: SessionState,
  ): Promise<SessionState> {
    const now = this.now();
    const forked = forkSessionState(source, {
      sessionId: this.createSessionId(),
      now,
    });

    await sessionStore.appendEvent(forked.sessionId, {
      type: "fork",
      createdAt: now,
      parentSessionId: source.sessionId,
    });
    await sessionStore.saveSession(forked);

    return forked;
  }

  private async loadConfigSnapshot(): Promise<void> {
    this.originalConfig = existsSync(this.configPath)
      ? readFileSync(this.configPath, "utf8")
      : "{}";
    const loadedConfig = loadConfigFile(this.configPath);
    this.savedConfig = cloneConfig(loadedConfig);
    this.draftConfig = cloneConfig(loadedConfig);
    this.publishConfigState();
  }

  private publishConfigState(): void {
    if (!this.savedConfig || !this.draftConfig) {
      return;
    }

    const diff = createConfigDiff(redact(this.savedConfig), redact(this.draftConfig));
    this.interaction.configSnapshotUpdated({
      filePath: this.configPath,
      config: cloneConfig(this.draftConfig),
      dirty: diff !== undefined,
      diff,
      updatedAt: this.now(),
    });
    this.interaction.configValidationUpdated(validateConfigSnapshot(this.draftConfig));
  }

  private async ensureInitialized(): Promise<void> {
    if (!this.initialized) {
      this.initialized = (async () => {
        await this.persistence.initialize();
      })();
    }

    await this.initialized;
  }

  private async ensureRuntimeSession(): Promise<SessionState> {
    if (this.runtimeSession) {
      return this.runtimeSession;
    }

    const workspace = await this.resolveWorkspaceForCwd(this.cwd);
    const session = createSessionState({
      sessionId: this.createSessionId(),
      kind: "interactive",
      mode: this.mode,
      workspaceKey: workspace.key,
      workspacePath: workspace.path,
      now: this.now(),
    });
    this.runtimeSession = {
      ...session,
      title: "",
    };
    this.persistence.hydrate?.(this.runtimeSession);
    this.emitSessionSummary();
    return this.runtimeSession;
  }

  private async getWorkspaceInfo(): Promise<WorkspaceInfo> {
    if (this.runtimeSession) {
      return {
        key: this.runtimeSession.workspaceKey,
        path: this.runtimeSession.workspacePath,
      };
    }

    return this.resolveWorkspaceForCwd(this.cwd);
  }

  private getSessionStore(): SessionStore | undefined {
    if (!this.sessionsStorePath) {
      return undefined;
    }

    if (!this.sessionStore) {
      this.sessionStore = new SessionStore(this.sessionsStorePath);
    }

    return this.sessionStore;
  }

  /**
   * 推送模型、token 与费用快照。
   *
   * `/status` 面板和状态栏都读这份数据，所以在每次会话摘要变化时一并更新，
   * 保证「用了多少」不会落后于对话本身。
   */
  private emitRuntimeUsage(): void {
    const runtime = {
      trust: trustStatus(this.cwd),
      modelName: this.config.model?.model ?? "n/a",
      usage: this.usageTracker.snapshot(),
      cost: this.costTracker.hasUnpricedModels() ? undefined : this.costTracker.snapshot(),
    };
    const digest = JSON.stringify(runtime);
    if (digest === this.lastRuntimeDigest) {
      return;
    }

    this.lastRuntimeDigest = digest;
    this.interaction.runtimeUsageUpdated(runtime);
  }

  private emitSessionSummary(): void {
    this.emitRuntimeUsage();
    const session = this.syncRuntimeSession();
    if (!session) {
      return;
    }

    const summary = createSessionSummary(session);
    const digest = JSON.stringify(summary);
    if (digest === this.lastSessionDigest) {
      return;
    }

    this.lastSessionDigest = digest;
    this.interaction.sessionChanged(summary);
  }

  private syncRuntimeSession(): SessionState | undefined {
    if (!this.runtimeSession) {
      return undefined;
    }

    const now = this.now();
    this.runtimeSession = {
      ...this.runtimeSession,
      mode: this.mode,
      messages: [...this.messages],
      pendingPlan: this.pendingPlan,
      status: this.status,
      updatedAt: now,
      lastActiveAt: now,
      title: "",
    };
    return this.runtimeSession;
  }

  private async updateStatus(status: SessionStatus, reason?: string): Promise<void> {
    await this.ensureRuntimeSession();
    this.status = status;
    await this.persistence.updateStatus(status, reason);
    this.emitSessionSummary();
  }

  private getProvider(): LLMProvider {
    if (!this.provider) {
      this.provider = this.dependencies.provider ?? createProviderFromConfig(this.config);
    }

    return this.provider;
  }

  private getToolRegistry(): ToolRegistry {
    if (!this.toolRegistry) {
      this.toolRegistry = this.dependencies.toolRegistry ?? createDefaultToolRegistry();
      this.registerSpawnAgentTool(this.toolRegistry);
    }

    return this.toolRegistry;
  }

  /**
   * 注册 spawn_agent。
   *
   * 它不进 createDefaultToolRegistry：那里是无依赖的静态工具，而 spawn_agent
   * 需要闭包捕获运行时上下文。没有可委派的 agent 定义时不注册——空 enum 的
   * 工具只会让模型困惑。
   */
  private registerSpawnAgentTool(registry: ToolRegistry): void {
    if (this.config.agents?.enabled === false) {
      return;
    }

    const definitions = this.dependencies.agentDefinitions ?? loadAgentDefinitions(this.cwd);
    if (definitions.length === 0) {
      return;
    }

    registry.register(
      createSpawnAgentTool({
        definitions,
        parentContext: () => {
          if (!this.activeRunContext) {
            throw new Error("spawn_agent 只能在任务执行期间调用");
          }
          return this.activeRunContext;
        },
        onAgentStart: (agentId, definition, task) => {
          this.subAgentTitles.set(agentId, definition.name);
          this.interaction.taskUpdated({
            id: agentId,
            title: `${definition.name}: ${redactText(task).slice(0, 60)}`,
            status: "running",
            mode: this.mode,
          });
        },
        onAgentProgress: (agentId, detail) => {
          this.interaction.taskUpdated({
            id: agentId,
            title: `${this.subAgentTitles.get(agentId) ?? "agent"}`,
            status: "running",
            mode: this.mode,
            detail,
          });
        },
        onAgentFinish: (agentId, success, detail) => {
          this.interaction.taskUpdated({
            id: agentId,
            title: `${this.subAgentTitles.get(agentId) ?? "agent"}`,
            status: success ? "completed" : "failed",
            mode: this.mode,
            detail,
          });
          this.subAgentTitles.delete(agentId);
        },
      }),
    );
  }

  private getMCPManager(): Pick<MCPServerManager, "startAll"> &
    Partial<Pick<MCPServerManager, "stopAll">> {
    if (!this.mcpManager) {
      this.mcpManager =
        this.dependencies.mcpManager ??
        new MCPServerManager(this.config.mcpServers, this.getToolRegistry(), {
          cwd: this.cwd,
          onWarning: (message) => this.interaction.warning(message),
        });
    }

    return this.mcpManager;
  }
}

export function createTUIChatController(
  config: Config,
  dependencies: TUIChatControllerDependencies = {},
): TUIChatController {
  return new DefaultTUIChatController(config, dependencies);
}
