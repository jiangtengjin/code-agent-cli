import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { WorkspaceFS } from "../sandbox/workspace.js";
import type { ToolResult } from "../types/tool.js";
import { generateDiff } from "../utils/diff.js";
import { redactText } from "../utils/redact.js";
import { type ChangeRecord, Journal } from "./journal.js";
import { commitVersion } from "./native.js";
import {
  type Candidate,
  ChangeError,
  type PreparedChange,
  type Snapshot,
  conflict,
  fileIdentity,
  preview,
  propose,
  sameVersion,
  snapshot,
} from "./preview.js";
import { describeGroup, matchesAfter, preflight } from "./restore.js";

export { ChangeError, isFileMutation, type PreparedChange } from "./preview.js";
export interface ChangeOptions {
  root: string;
  cwd?: string;
  sessionId: string;
  storageDir?: string;
  guard?: (absolutePath: string) => void | Promise<void>;
}
interface Attempt {
  runId: string;
  callId: string;
  signal?: AbortSignal;
}

function matchesBefore(record: Snapshot, state: Snapshot): boolean {
  return (
    record.rootIdentity === state.rootIdentity &&
    record.parentIdentity === state.parentIdentity &&
    record.beforeIdentity === state.beforeIdentity &&
    sameVersion(record.before, state.before) &&
    record.missingDirs.join("\n") === state.missingDirs.join("\n")
  );
}

/** The preview is a single-use capability. Its public metadata contains no mutable candidate bytes. */
export class ChangeStore {
  private readonly pending = new WeakMap<PreparedChange, Candidate>();
  private readonly journal: Journal;
  private readonly workspace: WorkspaceFS;
  private readonly root: string;

  constructor(private readonly options: ChangeOptions) {
    this.root = realpathSync.native(options.root);
    this.workspace = new WorkspaceFS(options.cwd ?? options.root);
    if (this.workspace.root !== this.root)
      throw new ChangeError("POLICY_DENIED", "工作区身份不匹配");
    const identity = fileIdentity(lstatSync(this.root, { bigint: true }));
    this.journal = new Journal(this.root, identity, options.sessionId, options.storageDir);
  }

  async prepare(name: string, args: Record<string, unknown>): Promise<PreparedChange> {
    return this.prepareChange(name, args, false);
  }

  private async prepareChange(name: string, args: Record<string, unknown>, rules: boolean) {
    if (typeof args.path !== "string") throw new ChangeError("TOOL_ERROR", "缺少目标文件路径");
    const path = this.workspace.check(args.path, rules ? "rules" : "write");
    await this.options.guard?.(path);
    const candidate = propose(snapshot(this.workspace, path, rules), name, args, rules);
    const prepared = preview(candidate, this.journal.persistent);
    this.pending.set(prepared, candidate);
    return prepared;
  }

  private current(change: Pick<ChangeRecord, "relativePath" | "rules">) {
    return snapshot(this.workspace, join(this.root, change.relativePath), change.rules);
  }

  private writable(restoreId?: string) {
    const { records, restore } = this.journal.history();
    const pending = records.find(
      (c) => c.phase === "prepared" || (c.phase === "uncertain" && !c.review),
    );
    if (pending)
      throw new ChangeError(
        "EFFECT_UNKNOWN",
        `请先核对 ${pending.relativePath} (${pending.changeId})`,
      );
    if (restore && restore.id !== restoreId)
      conflict(`恢复未完成，请先核对并继续 ${restore.command}`);
  }

  async commit(
    prepared: PreparedChange,
    attempt: Attempt,
  ): Promise<ToolResult & { changeId?: string }> {
    const change = this.pending.get(prepared);
    this.pending.delete(prepared);
    if (!change) conflict("预览已过期，请重新审批");
    const { relativePath: path, beforeContent, afterContent } = change;
    return this.journal.locked(async () => {
      this.writable();
      const history = this.journal.history();
      if (
        history.records.some((r) => r.groupId === attempt.runId) &&
        history.groups.at(-1) !== attempt.runId
      ) {
        conflict("执行轮次已结束，请重新提交");
      }
      const changeId = await this.apply(change, attempt);
      const diff = generateDiff(beforeContent, afterContent, path);
      return {
        success: true,
        changeId,
        effect: changeId ? "applied" : "none",
        status: "succeeded",
        data: { path, status: changeId ? "applied" : "unchanged", length: afterContent?.length },
        metadata: { filePath: path, diff },
      };
    });
  }

  private async apply(
    change: Candidate,
    attempt: Attempt,
    compensates?: string,
    cleanup: string[] = [],
  ) {
    const { runId, callId, signal } = attempt;
    const path = join(this.root, change.relativePath);
    await this.options.guard?.(path);
    signal?.throwIfAborted();
    if (!matchesBefore(change, this.current(change)))
      conflict(`${change.relativePath} 的版本或所在目录已变化，请重新预览`);
    const { beforeContent, afterContent, summary, ...metadata } = change;
    if (sameVersion(change.before, change.after)) return;
    this.journal.backup(change.before, beforeContent);
    this.journal.backup(change.after, afterContent);
    const changeId = randomUUID();
    const record: ChangeRecord = {
      ...metadata,
      changeId,
      runId,
      groupId: runId,
      callId,
      createdAt: new Date().toISOString(),
      phase: "prepared",
      compensates,
    };
    this.journal.append({ type: "prepared", record });
    let committed = false;
    try {
      const receipt = await commitVersion(
        this.root,
        change,
        cleanup,
        async (receipt) => {
          await this.options.guard?.(path);
          this.journal.append({ type: "reserved", changeId, receipt });
        },
        signal,
      );
      committed = true;
      this.journal.append({ type: "committed", changeId });
      if (!matchesAfter({ ...record, receipt }, this.current(change))) conflict("写后回读校验失败");
      this.journal.append({ type: "applied", changeId });
      return changeId;
    } catch (error) {
      if (committed || (error instanceof ChangeError && error.code === "EFFECT_UNKNOWN")) {
        throw new ChangeError(
          "EFFECT_UNKNOWN",
          `需核对已提交文件 ${change.relativePath} (${changeId})，请使用 /diff`,
        );
      }
      this.journal.append({ type: "aborted", changeId });
      throw error;
    }
  }

  /** No tools run during recovery. Matching bytes alone cannot prove ownership. */
  async reconcile(): Promise<string[]> {
    return this.journal.locked(async () => {
      const lines: string[] = [];
      const { records, restore } = this.journal.history();
      for (const record of records) {
        const { changeId, relativePath } = record;
        let phase = record.phase;
        if (phase === "prepared") {
          phase = "uncertain";
          try {
            const current = this.current(record);
            if (matchesBefore(record, current)) phase = "aborted";
            else if (
              (record.committed || (!record.before.exists && record.after.exists)) &&
              matchesAfter(record, current)
            )
              phase = "applied";
          } catch {
            /* A changed path or permission is not evidence that a write failed. */
          }
          this.journal.append({ type: phase, changeId });
        }
        const label = {
          uncertain: "待核对",
          aborted: "未生效",
          applied: record.compensates ? "已恢复" : "已生效",
        }[phase];
        if (phase === "uncertain") {
          const review =
            record.review === "applied"
              ? "已人工确认生效，请跳过该动作"
              : record.review === "not-applied"
                ? "已人工确认未生效，请重新提议并审批"
                : `待核对，请检查磁盘后执行 /reconcile ${changeId} applied 或 /reconcile ${changeId} not-applied`;
          lines.push(
            `${relativePath} (${changeId}) · 调用 ${record.callId} · ${record.createdAt ?? "时间未知"} · ${review}`,
          );
        } else lines.push(`${label} ${relativePath} (${changeId})`);
      }
      if (restore) lines.push(`恢复中断，请核对后继续 ${restore.command}`);
      return lines;
    });
  }

  /** An earlier step may have been followed by another successful write to the same path. */
  async checkApplied(changeIds: string[]): Promise<void> {
    if (!changeIds.length) return;
    await this.journal.locked(async () => {
      this.writable();
      const { records, groups } = this.journal.history();
      const active = records.filter(
        (c) => c.phase === "applied" && !c.compensates && groups.includes(c.groupId),
      );
      const paths = new Set<string>();
      for (const id of changeIds) {
        const record = active.find((item) => item.changeId === id);
        if (!record) conflict(`变更 ${id} 不存在或已撤销，请重新核对计划步骤`);
        paths.add(record.relativePath);
      }
      const latest = new Map(active.map((item) => [item.relativePath, item]));
      for (const path of paths) {
        const item = latest.get(path);
        if (!item) conflict("变更记录不完整");
        await this.options.guard?.(join(this.root, path));
        try {
          if (matchesAfter(item, this.current(item))) continue;
        } catch {
          /* Report path changes and content mismatches consistently. */
        }
        conflict(`${path} 与上次写入不符，请使用 /diff 并人工核对`);
      }
    });
  }

  async recordExternal(runId: string, description: string): Promise<void> {
    await this.journal.locked(async () => {
      this.writable();
      this.journal.append({
        type: "external",
        runId,
        description: redactText(description).slice(0, 400),
      });
    });
  }

  async command(
    input: string,
    confirm?: (preview: string) => Promise<boolean>,
    signal?: AbortSignal,
  ): Promise<string> {
    const [command, ...words] = input.trim().split(/\s+/);
    const arg = words.join(" ");
    signal?.throwIfAborted();
    if (command === "/init" && !arg) return this.initializeRules(confirm, signal);
    if (command === "/checkpoint" && arg !== "list") {
      return this.journal.locked(async () => {
        this.writable();
        const id = randomUUID();
        const name = redactText(arg).slice(0, 100);
        const head = this.journal.history().groups.at(-1);
        this.journal.append({ type: "checkpoint", id, name, head });
        return `检查点 ${id} ${name}${this.journal.persistent ? "" : " · 退出后不可恢复"}`;
      });
    }
    this.journal.load();
    if (command === "/reconcile") {
      const [changeId, review] = words;
      if (words.length !== 2 || (review !== "applied" && review !== "not-applied"))
        throw new ChangeError("TOOL_ERROR", "用法 /reconcile <变更ID> applied|not-applied");
      const record = this.journal.history().records.find((item) => item.changeId === changeId);
      if (!record || record.phase !== "uncertain" || record.review)
        conflict("未找到本会话的待核对变更");
      const guard = () => this.options.guard?.(join(this.root, record.relativePath));
      await guard();
      const sequence = this.journal.sequence;
      const result =
        review === "applied"
          ? "已人工确认生效，跳过该动作"
          : "已人工确认未生效，重新提议时需再次审批";
      const prompt = [
        record.relativePath,
        record.callId,
        record.createdAt,
        changeId,
        result,
        "仅记录人工判断，不能据此撤销该文件或证明验证通过",
      ].join("\n");
      if (!confirm || !(await confirm(prompt))) return "暂不处理，仍需人工核对";
      return this.journal.locked(async () => {
        if (this.journal.sequence !== sequence) conflict("核对期间变更日志已更新");
        await guard();
        signal?.throwIfAborted();
        this.journal.append({ type: "reviewed", changeId, review });
        return result;
      });
    }
    if (command === "/checkpoint") {
      const { marks, groups } = this.journal.history();
      return (
        marks
          .map(
            (m) => `${m.id} ${m.name} · ${!m.head || groups.includes(m.head) ? "可用" : "非祖先"}`,
          )
          .join("\n") || "暂无检查点"
      );
    }
    if (command === "/diff" && words.length <= 1)
      return describeGroup(this.journal, (item) => this.current(item), arg);
    if (!((command === "/undo" && !arg) || (command === "/restore" && words.length === 1)))
      throw new ChangeError(
        "TOOL_ERROR",
        "用法 /diff [组ID] · /checkpoint [名称|list] · /undo · /restore <检查点ID> · /init",
      );

    const operation = input.trim();
    const inspect = () => preflight(this.journal, (item) => this.current(item), operation, arg);
    const sequence = this.journal.sequence;
    const draft = inspect();
    if (!draft) return arg ? "当前已在该检查点" : "暂无可撤销变更";
    this.writable(draft.batch.id);
    for (const item of draft.remaining)
      await this.options.guard?.(join(this.root, item.relativePath));
    if (!confirm || !(await confirm(draft.text))) return "未确认，未执行恢复";
    signal?.throwIfAborted();
    return this.journal.locked(async () => {
      if (sequence !== this.journal.sequence) conflict("审批期间变更历史已更新，请重新核对");
      const plan = inspect();
      if (!plan || plan.text !== draft.text) conflict("恢复预览已变化，请重新确认");
      const { batch, remaining, cleanup, warnings } = plan;
      this.writable(batch.id);
      for (const item of remaining) await this.options.guard?.(join(this.root, item.relativePath));
      signal?.throwIfAborted();
      if (!this.journal.history().restore) this.journal.append(batch);
      const restored: string[] = [];
      for (const change of remaining) {
        try {
          await this.apply(
            change,
            { runId: batch.id, callId: randomUUID(), signal },
            batch.id,
            cleanup,
          );
          restored.push(change.relativePath);
        } catch (error) {
          const message = error instanceof Error ? error.message : "恢复中断";
          const code = error instanceof ChangeError ? error.code : "STATE_ERROR";
          const pending = remaining.slice(restored.length).map((c) => c.relativePath);
          if (signal?.aborted) throw error;
          throw new ChangeError(
            code,
            `${message}\n已恢复 ${restored.join("、") || "无"} · 待核对 ${pending.join("、")}\n核对后继续 ${operation}`,
          );
        }
      }
      this.journal.append({ type: "restored", id: batch.id });
      return [`已恢复 ${batch.groups.length} 个变更组 · ${restored.join("、")}`, ...warnings].join(
        "\n",
      );
    });
  }

  private async initializeRules(
    confirm?: (preview: string) => Promise<boolean>,
    signal?: AbortSignal,
  ) {
    const path = join(this.root, "AGENTS.md");
    await this.options.guard?.(path);
    const state = snapshot(this.workspace, path, true);
    const old = state.beforeContent ?? "";
    const eol = old.includes("\r\n") ? "\r\n" : "\n";
    const template = [
      "## 项目协作约定",
      "",
      "- 修改前先阅读相关代码，保留已有的用户改动。",
      "- 说明改动范围和验证结果，列明尚未执行的检查。",
      "",
    ].join(eol);
    if (old.includes(template)) return "AGENTS.md 已包含项目协作约定";
    const content = old ? `${old}${old.endsWith("\n") ? "" : eol}${eol}${template}` : template;
    // Build the candidate from the exact bytes used to produce the merge, never a second read.
    const change = propose(
      state,
      state.before.exists ? "write_file" : "create_file",
      { content },
      true,
    );
    const prepared = preview(change, this.journal.persistent);
    this.pending.set(prepared, change);
    if (!confirm || !(await confirm(`${old ? "合并" : "创建"}根目录规则\n${prepared.preview}`)))
      return "未确认，未修改 AGENTS.md";
    await this.commit(prepared, { runId: randomUUID(), callId: randomUUID(), signal });
    return "已更新 AGENTS.md，可用 /rules 查看生效规则";
  }
}
