import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { ChangeStore } from "../checkpoints/index.js";
import { failure } from "../core/result.js";
import type { RunResult } from "../core/result.js";
import type { CostTracker } from "../llm/cost-tracker.js";
import { resolveTrust } from "../permissions/trust.js";
import type { ChatMode } from "../types/mode.js";
import type { PlanState } from "../types/plan.js";
import type { LLMMessage } from "../types/provider.js";
import type { CallRecord } from "../types/session.js";
import type { SessionKind, SessionState, SessionStatus } from "../types/session.js";
import { createSessionState, deriveSessionTitle, forkSessionState } from "./runtime.js";
import { SessionStore } from "./store.js";
import type { UsageTracker } from "./usage.js";
import { resolveWorkspace } from "./workspace.js";

type SessionPersistenceOptions = {
  onSessionChange?: () => void;
  enabled: boolean;
  storePath?: string;
  kind: SessionKind;
  cwd?: string;
  usageTracker: UsageTracker;
  costTracker: CostTracker;
  getMode: () => ChatMode;
  getMessages: () => LLMMessage[];
  getPendingPlan: () => PlanState | undefined;
};

function nowIso(): string {
  return new Date().toISOString();
}

export class SessionPersistence {
  private readonly enabled: boolean;
  private readonly store?: SessionStore;
  private readonly cwd: string;
  private workspace?:
    | {
        path: string;
        key: string;
      }
    | undefined;
  private session?: SessionState;
  private changes?: ChangeStore;
  private pendingId = randomUUID();
  private unlock?: () => Promise<void>;
  async release() {
    const unlock = this.unlock;
    this.unlock = undefined;
    await unlock?.();
  }
  private waiting?: CallRecord;
  private confirmed: string[] = [];
  reviewRequired() {
    return this.waiting ?? this.session?.review;
  }
  confirmedActions() {
    return [...this.confirmed, ...(this.session?.confirmedActions ?? [])];
  }
  async decideReview(id: string, decision: string) {
    const review = this.reviewRequired();
    if (!review || review.callId !== id || !["applied", "not-applied"].includes(decision))
      throw new Error("需要匹配的待核对动作和明确结论");
    if (this.store && this.session) {
      const unlock = await this.store.acquire(this.session.sessionId);
      try {
        await this.store.checkVersion(this.session);
        await this.store.appendEvent(this.session.sessionId, {
          type: "review",
          createdAt: nowIso(),
          fingerprint: review.fingerprint,
          decision,
        });
        this.session.review = undefined;
        this.session.inFlight = undefined;
        if (decision === "applied")
          this.session.confirmedActions = [
            ...(this.session.confirmedActions ?? []),
            review.fingerprint,
          ];
        await this.persistState();
      } finally {
        await unlock();
      }
    } else if (decision === "applied") this.confirmed.push(review.fingerprint);
    this.waiting = undefined;
  }
  async recordCall(call?: CallRecord) {
    this.waiting = call?.external ? call : undefined;
    if (!this.session || !this.store) return;
    await this.store.appendEvent(this.session.sessionId, {
      type: "call",
      createdAt: nowIso(),
      call,
    });
    this.session.inFlight = call;
  }
  getChanges() {
    this.changes ??= new ChangeStore({
      cwd: this.cwd,
      root: resolveTrust(this.cwd).root,
      sessionId: this.session?.sessionId ?? this.pendingId,
      storageDir: this.enabled ? this.options.storePath : undefined,
      guard: () => {
        if (!resolveTrust(this.cwd).trusted)
          throw Object.assign(new Error("工作区未信任"), { code: "POLICY_DENIED" });
      },
    });
    return this.changes;
  }
  async checkpointSession() {
    await this.ensureSession();
    await this.persistState();
  }
  private status: SessionStatus = "idle";
  private lastPersistedMessageCount = 0;
  private lastPersistedPlanState: string | null = null;
  private lastPersistedStatus: SessionStatus | undefined;

  constructor(private readonly options: SessionPersistenceOptions) {
    this.enabled = options.enabled && Boolean(options.storePath);
    this.store =
      this.enabled && options.storePath ? new SessionStore(options.storePath) : undefined;
    this.cwd = options.cwd ?? process.cwd();
  }

  async initialize(): Promise<void> {
    if (!this.enabled || !this.store) {
      return;
    }

    this.workspace = await resolveWorkspace(this.cwd);
  }

  hydrate(state: SessionState): void {
    if (this.session?.sessionId !== state.sessionId) {
      this.changes = undefined;
      this.options.onSessionChange?.();
    }
    this.workspace = {
      key: state.workspaceKey,
      path: state.workspacePath,
    };
    this.confirmed = [];
    this.waiting = state.review;
    this.session = structuredClone(state);
    this.status = state.status;
    this.lastPersistedMessageCount = state.messages.length;
    this.lastPersistedPlanState = JSON.stringify(state.pendingPlan ?? null);
    this.lastPersistedStatus = state.status;
  }

  getCurrentState(): SessionState | undefined {
    if (!this.session) {
      return undefined;
    }

    const messages = [...this.options.getMessages()];
    const state: SessionState = {
      ...this.session,
      mode: this.options.getMode(),
      messages,
      pendingPlan: this.options.getPendingPlan(),
      usage: this.options.usageTracker.snapshot(),
      cost: this.options.costTracker.snapshot(),
      status: this.status,
    };
    state.title = deriveSessionTitle({ ...state, title: "" });
    return state;
  }

  async forkCurrentSession(title?: string): Promise<SessionState | undefined> {
    if (!this.store) {
      return undefined;
    }

    const currentState = this.getCurrentState();
    if (!currentState) {
      return undefined;
    }

    const forked = forkSessionState(currentState, {
      sessionId: randomUUID(),
      now: nowIso(),
      title,
    });

    await this.store.appendEvent(forked.sessionId, {
      type: "fork",
      createdAt: nowIso(),
      parentSessionId: currentState.sessionId,
    });
    await this.store.saveSession(forked);

    this.hydrate(forked);
    return forked;
  }

  async archiveCurrentSession(): Promise<SessionState | undefined> {
    if (!this.store || !this.session) {
      return undefined;
    }

    const archivedAt = nowIso();
    await this.store.setArchiveState(this.session.sessionId, true, archivedAt);
    await this.store.appendEvent(this.session.sessionId, {
      type: "archive",
      createdAt: archivedAt,
    });

    const archived = await this.store.loadSession(this.session.sessionId);
    this.clearActiveSession();
    return archived;
  }

  clearActiveSession(): void {
    this.changes = undefined;
    this.options.onSessionChange?.();
    this.waiting = undefined;
    this.confirmed = [];
    this.session = undefined;
    this.pendingId = randomUUID();
    this.status = "idle";
    this.lastPersistedMessageCount = 0;
    this.lastPersistedPlanState = null;
    this.lastPersistedStatus = undefined;
  }

  async recordRun(run: RunResult, final: boolean) {
    if (!this.store) return;
    await this.ensureSession();
    if (!this.session) return;
    if (!final) {
      if (realpathSync.native(this.session.workspacePath) !== resolveTrust(this.cwd).root)
        throw failure("POLICY_DENIED", "其他工作区会话仅可查看，请进入对应目录再执行");
      if (this.session.readOnly) throw new Error(this.session.readOnly);
      const identity = resolveTrust(this.cwd).identity;
      if (this.session.workspaceIdentity && identity !== this.session.workspaceIdentity)
        throw new Error("工作区身份已变化");
      this.session.workspaceIdentity = identity;
      this.unlock = await this.store.acquire(this.session.sessionId);
      await this.store.checkVersion(this.session);
    }
    this.session.activeRun = final ? undefined : { runId: run.runId, taskId: run.taskId };
    if (final) {
      this.session.lastRun = structuredClone(run);
      if (this.waiting) {
        this.session.review = this.waiting;
        this.session.inFlight = undefined;
        await this.store.appendEvent(this.session.sessionId, {
          type: "review",
          review: this.waiting,
          createdAt: nowIso(),
        });
      }
    }
    await this.store.appendEvent(this.session.sessionId, {
      type: "run",
      usage: this.options.usageTracker.snapshot(),
      cost: this.options.costTracker.snapshot(),
      createdAt: nowIso(),
      run,
      final,
    });
    await this.persistState();
  }

  async updateStatus(status: SessionStatus, reason?: string): Promise<void> {
    this.status = status;

    if (!this.session || !this.store) {
      return;
    }

    if (this.lastPersistedStatus !== status) {
      await this.store.appendEvent(this.session.sessionId, {
        type: "status",
        createdAt: nowIso(),
        status,
        reason,
      });
      this.lastPersistedStatus = status;
    }

    await this.persistState();
  }

  async handleMessagesChanged(messages: LLMMessage[]): Promise<void> {
    if (!this.enabled || !this.store) {
      return;
    }

    if (messages.length === 0 && !this.session) {
      return;
    }

    if (messages.length > 0) {
      await this.ensureSession();
    }

    if (!this.session) {
      return;
    }

    if (messages.length < this.lastPersistedMessageCount) {
      this.lastPersistedMessageCount = 0;
    }

    for (const message of messages.slice(this.lastPersistedMessageCount)) {
      await this.store.appendEvent(this.session.sessionId, {
        type: "message",
        createdAt: nowIso(),
        message,
      });
    }

    this.lastPersistedMessageCount = messages.length;
    await this.persistState();
  }

  async handlePlanStateChanged(planState?: PlanState): Promise<void> {
    if (!this.enabled || !this.store) {
      return;
    }

    if (!this.session && !planState) {
      return;
    }

    if (planState) {
      await this.ensureSession();
    }

    if (!this.session) {
      return;
    }

    const serialized = JSON.stringify(planState ?? null);
    if (serialized !== this.lastPersistedPlanState) {
      await this.store.appendEvent(this.session.sessionId, {
        type: "plan",
        createdAt: nowIso(),
        planState: planState ?? null,
      });
      this.lastPersistedPlanState = serialized;
    }

    await this.persistState(planState ?? null);
  }

  async handleSessionUpdated(reason?: string): Promise<void> {
    if (!this.enabled || !this.store || !this.session) {
      return;
    }

    if (reason === "clear") {
      await this.store.appendEvent(this.session.sessionId, {
        type: "clear",
        createdAt: nowIso(),
      });
      this.lastPersistedMessageCount = 0;
      this.lastPersistedPlanState = null;
    }

    await this.persistState();
  }

  private async ensureSession(): Promise<void> {
    if (!this.enabled || !this.store || this.session) {
      return;
    }

    if (!this.workspace) {
      this.workspace = await resolveWorkspace(this.cwd);
    }

    this.session = createSessionState({
      sessionId: this.pendingId,
      kind: this.options.kind,
      mode: this.options.getMode(),
      workspaceKey: this.workspace.key,
      workspacePath: this.workspace.path,
      now: nowIso(),
    });
  }

  private async persistState(planOverride?: PlanState | null): Promise<void> {
    if (!this.store || !this.session) {
      return;
    }

    const now = nowIso();
    const messages = [...this.options.getMessages()];
    const state: SessionState = {
      ...this.session,
      mode: this.options.getMode(),
      messages,
      pendingPlan:
        planOverride === null ? undefined : (planOverride ?? this.options.getPendingPlan()),
      usage: this.options.usageTracker.snapshot(),
      cost: this.options.costTracker.snapshot(),
      status: this.status,
      updatedAt: now,
      lastActiveAt: now,
    };
    state.title = deriveSessionTitle({ ...state, title: "" });

    await this.store.saveSession(state);
    this.session = structuredClone(state);
    this.lastPersistedStatus = state.status;
  }
}
