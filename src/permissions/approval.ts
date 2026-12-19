import { createHash, randomBytes } from "node:crypto";
import type { InteractionEventBridge } from "../interaction/bridge.js";
import type { ApprovalRequest } from "../interaction/events.js";
import type { LLMToolCall } from "../types/provider.js";
import { redact } from "../utils/redact.js";
import { PermissionScope, canGrantPermission, grantPermission } from "./policy.js";
import { resolveTrust } from "./trust.js";

type Waiting = {
  call: LLMToolCall;
  binding: string;
  finish: (resolution: "approved_once" | "rejected" | "cancelled", error?: Error) => void;
};
type DeferredGrant = { scope: "session" | "persistent"; binding: string };

function approvalBinding(call: LLMToolCall, cwd: string) {
  const trust = resolveTrust(cwd);
  if (!trust.digest) throw Object.assign(new Error("无法核对工作区"), { code: "POLICY_DENIED" });
  return createHash("sha256")
    .update(JSON.stringify([trust.digest, trust.trusted, call.id, call.name, call.args]))
    .digest("hex");
}

export function displayApproval(view: ApprovalRequest) {
  return [
    `${view.title} · ${view.risk}`,
    view.workingDirectory,
    view.summary,
    view.diff,
    `/approve ${view.id} 批准一次   /reject ${view.id} 拒绝`,
    canGrantPermission(view.toolCall.name)
      ? "仅本次批准，可选 session 或 persistent 明确授权相同参数"
      : "此操作仅允许单次批准",
  ]
    .filter(Boolean)
    .join("\n");
}

export class ApprovalService {
  readonly permissions = new PermissionScope();
  private deferred = new WeakMap<LLMToolCall, DeferredGrant>();
  private used = new Set<string>();
  private pending = new Map<string, Waiting>();
  constructor(
    private bridge: InteractionEventBridge,
    private cwd: string,
    private present?: (view: ApprovalRequest) => void,
  ) {}
  get size() {
    return this.pending.size;
  }
  ask(call: LLMToolCall, signal: AbortSignal, preview?: string) {
    signal.throwIfAborted();
    this.deferred.delete(call);
    const binding = approvalBinding(call, this.cwd);
    let id: string;
    do {
      id = `A${randomBytes(3).toString("hex").toUpperCase()}`;
    } while (this.used.has(id));
    this.used.add(id);
    const external = call.name.startsWith("mcp_") || call.name === "run_terminal";
    const view: ApprovalRequest = redact({
      id,
      toolCall: call,
      title: `Confirm ${call.name}`,
      summary: JSON.stringify(redact(call.args)) + (external ? " · 外部影响不可撤销" : ""),
      workingDirectory: this.cwd,
      risk: ["edit_file", "create_file"].includes(call.name) ? "medium" : "high",
      diff: preview,
    });
    return new Promise<boolean>((resolve, reject) => {
      const cancel = () => finish("cancelled");
      const finish: Waiting["finish"] = (resolution, error) => {
        if (!this.pending.delete(id)) return;
        signal.removeEventListener("abort", cancel);
        try {
          this.bridge.approvalResolved(id, resolution);
          if (error) reject(error);
          else resolve(resolution === "approved_once");
        } catch (error) {
          reject(error);
        }
      };
      this.pending.set(id, { call, binding, finish });
      signal.addEventListener("abort", cancel, { once: true });
      try {
        this.bridge.approvalRequested(view);
        this.present?.(view);
      } catch (error) {
        this.pending.delete(id);
        signal.removeEventListener("abort", cancel);
        reject(error);
      }
    });
  }
  resolve(
    approved: boolean,
    id?: string,
    scope?: string,
    verify?: (call: LLMToolCall) => void,
  ): string {
    const key = id?.toUpperCase() ?? (this.size === 1 ? [...this.pending.keys()][0] : "");
    const item = this.pending.get(key);
    if (!item)
      return this.size && !id
        ? `请指定审批 ID ${[...this.pending.keys()].join(" ")}`
        : `审批不存在或已失效 ${id ?? ""}`;
    if (approved && !this.matches(item.call, item.binding)) {
      const note = `工作区或动作已变化，审批已失效 ${key}`;
      item.finish("cancelled", Object.assign(new Error(note), { code: "POLICY_DENIED" }));
      return note;
    }
    if (approved && scope) {
      if (scope === "verify" && item.call.name === "run_terminal" && verify) verify(item.call);
      else if (scope === "session" || scope === "persistent") {
        if (!canGrantPermission(item.call.name) || !resolveTrust(this.cwd).trusted)
          return "此操作仅允许单次批准";
        this.deferred.set(item.call, { scope, binding: item.binding });
      } else return "无效的授权范围";
    }
    item.finish(approved ? "approved_once" : "rejected");
    return (approved ? "approved: " : "rejected: ") + key;
  }
  private matches(call: LLMToolCall, binding: string) {
    try {
      return approvalBinding(call, this.cwd) === binding;
    } catch {
      return false;
    }
  }
  // 只有调度器确认这一次调用已经成功后，才可将用户选择转为可复用许可。
  commitGrant(call: LLMToolCall) {
    const choice = this.deferred.get(call);
    if (!choice) return;
    this.deferred.delete(call);
    if (!this.matches(call, choice.binding)) throw new Error("工作区或动作已变化");
    grantPermission(call.name, call.args, choice.scope, this.cwd, this.permissions);
  }
  discardGrant(call: LLMToolCall) {
    this.deferred.delete(call);
  }
  cancel() {
    this.deferred = new WeakMap();
    for (const item of this.pending.values()) item.finish("cancelled");
  }
  clearSession() {
    this.cancel();
    this.permissions.grants.clear();
  }
}
