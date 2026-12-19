import { randomUUID } from "node:crypto";
import type { ApprovalService } from "../permissions/approval.js";
import { listPermissions, revokePermission } from "../permissions/policy.js";
import { resolveTrust, revokeTrust, trustWorkspace } from "../permissions/trust.js";
import { resolveRules } from "../rules/index.js";
import { sandboxStatus } from "../sandbox/process.js";
import type { SessionPersistence } from "../session/persistence.js";
import { redactText } from "../utils/redact.js";
import { failure } from "./result.js";

export const localCommands = [
  ["trust", "查看工作区信任，allow 本次信任，revoke 撤销"],
  ["permissions", "查看许可，revoke <id> 撤销"],
  ["rules", "查看当前目录或指定路径的规则"],
  ["init", "预览并初始化 AGENTS.md"],
  ["diff", "查看最近一轮或指定组的变更"],
  ["checkpoint", "建立检查点，list 查看列表"],
  ["undo", "预览并撤销上一组变更"],
  ["restore", "预览并恢复到指定检查点"],
  ["reconcile", "核对未决动作 <ID> applied|not-applied"],
  ["cancel", "中断当前执行"],
] as const;

export function trustStatus(cwd: string) {
  const trust = resolveTrust(cwd);
  return redactText(
    [
      trust.root,
      sandboxStatus(),
      trust.trusted ? "已信任" : "受限 · /trust allow 本次信任",
      trust.projectPath ? (trust.trusted ? "项目配置 " : "已忽略 ") + trust.projectPath : "",
    ]
      .filter(Boolean)
      .join(" · "),
  );
}
export function isLocal(input: string) {
  return localCommands.some(([cmd]) => input.split(/\s+/)[0] === `/${cmd}`);
}
export async function executeLocal(
  input: string,
  ctx: {
    cwd: string;
    approvals: ApprovalService;
    signal: AbortSignal;
    interactive: boolean;
    persistence: Partial<
      Pick<
        SessionPersistence,
        | "getChanges"
        | "reviewRequired"
        | "decideReview"
        | "checkpointSession"
        | "getCurrentState"
        | "handlePlanStateChanged"
      >
    >;
    reset: () => Promise<void>;
  },
) {
  const { cwd, approvals, signal, persistence } = ctx;
  const [cmd, arg, id] = input.split(/\s+/);
  if (cmd === "/rules")
    return resolveRules(
      cwd,
      input
        .slice(6)
        .trim()
        .replace(/^"(.*)"$/, "$1") || ".",
    ).description;
  if (cmd === "/trust") {
    if (arg) {
      if (!ctx.interactive) return "信任工作区需要交互终端或 --trust-workspace";
      if (arg !== "allow" && arg !== "revoke") return "/trust allow | revoke";
      approvals.clearSession();
      if (arg === "allow") trustWorkspace(resolveTrust(cwd).root, cwd);
      else revokeTrust(cwd);
      await ctx.reset();
    }
    return trustStatus(cwd);
  }
  if (cmd === "/permissions") {
    if (arg === "revoke" && id) {
      approvals.cancel();
      return revokePermission(id, cwd, approvals.permissions) ? `已撤销 ${id}` : "未找到许可";
    }
    return (
      listPermissions(cwd, approvals.permissions)
        .map((grant) =>
          [
            grant.id,
            grant.name,
            grant.target,
            grant.scope,
            grant.scope === "session" ? "当前会话 · 切换或退出后失效" : "用户配置 · 持续至撤销",
          ].join(" · "),
        )
        .join("\n") || "无可用许可"
    );
  }
  if (cmd === "/cancel") return "没有运行中的任务";
  const write = ["/undo", "/restore", "/init", "/reconcile"].includes(cmd);
  if (write && !resolveTrust(cwd).trusted)
    throw failure("POLICY_DENIED", "工作区未信任，请先核对 /trust");
  if (write && !ctx.interactive) throw failure("APPROVAL_REQUIRED", "需要交互审批");
  const pending = persistence.reviewRequired?.();
  if (cmd === "/reconcile" && pending && pending.callId === arg) {
    if (!["applied", "not-applied"].includes(id)) return "/reconcile <ID> applied|not-applied";
    const ok = await approvals.ask(
      { name: "reconcile", id: randomUUID(), args: { input } },
      signal,
      `${pending.at} ${pending.name} ${pending.target} · 仅登记人工核对结论，不能作为验证通过的证据`,
    );
    if (!ok) return "核对已取消";
    await persistence.decideReview?.(arg, id);
    return `已记录 ${arg} ${id}`;
  }
  if (pending && write) return `请先核对 ${pending.callId}`;
  if (cmd === "/checkpoint" || cmd === "/init") await persistence.checkpointSession?.();
  const changes = persistence.getChanges?.();
  if (!changes) throw failure("STATE_ERROR", "会话没有变更日志");
  const result = await changes.command(
    input,
    (preview) =>
      approvals.ask({ name: cmd.slice(1), id: randomUUID(), args: { input } }, signal, preview),
    signal,
  );
  return redactText(result);
}
