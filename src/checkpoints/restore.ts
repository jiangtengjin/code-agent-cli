import { randomUUID } from "node:crypto";
import { generateDiff } from "../utils/diff.js";
import type { ChangeRecord, Journal, Restore } from "./journal.js";
import { type Candidate, type Snapshot, conflict, preview, sameVersion } from "./preview.js";

type Current = (record: ChangeRecord) => Snapshot;
export function matchesAfter(record: ChangeRecord, state: Snapshot): boolean {
  return (
    record.receipt !== undefined &&
    record.rootIdentity === state.rootIdentity &&
    record.receipt.afterIdentity === state.beforeIdentity &&
    sameVersion(record.after, state.before) &&
    (record.receipt.parentIdentity === state.parentIdentity ||
      Boolean(record.compensates && !state.before.exists && state.missingDirs.length))
  );
}

function pathsOf(records: ChangeRecord[], groupIds: string[]) {
  const paths = new Map<string, ChangeRecord[]>();
  for (const record of records) {
    if (record.phase !== "applied" || record.compensates || !groupIds.includes(record.groupId))
      continue;
    const path = record.relativePath;
    const items = paths.get(path) ?? [];
    items.push(record);
    paths.set(path, items);
  }
  return paths;
}

export function describeGroup(journal: Journal, current: Current, id?: string) {
  const { records, groups } = journal.history();
  const selected = id || groups.at(-1);
  const pending = records
    .filter((c) => (c.phase === "uncertain" && !c.review) || c.phase === "prepared")
    .map((c) => `待核对 ${c.relativePath} (${c.changeId})`);
  if (!selected) return [...pending, "暂无已归属的文件变更"].join("\n");
  const paths = pathsOf(records, [selected]);
  if (!paths.size) conflict("该变更组不存在或不属于当前会话");
  const lines = [...pending, `变更组 ${selected}`];
  for (const [path, items] of paths) {
    const first = items[0];
    const last = items[items.length - 1];
    let status = "已偏离";
    try {
      if (matchesAfter(last, current(last))) status = "与磁盘一致";
    } catch {
      status = "路径受保护或无法读取";
    }
    lines.push(`${path} · ${status}`);
    lines.push(
      generateDiff(journal.read(first.before), journal.read(last.after), path) || "无净变化",
    );
  }
  return lines.join("\n");
}

function digestOf(version: Snapshot["before"]) {
  return version.exists ? version.digest.slice(0, 12) : "不存在";
}

/** Simulate every after → before in reverse order, even though execution is folded by path. */
export function preflight(
  journal: Journal,
  current: Current,
  command: string,
  checkpoint?: string,
) {
  const { records, groups, restore, marks, external } = journal.history();
  if (restore && restore.command !== command) conflict(`请先完成 ${restore.command}`);
  let count = 1;
  if (checkpoint) {
    const mark = marks.find((item) => item.id === checkpoint);
    if (!mark || (mark.head && !groups.includes(mark.head)))
      conflict("检查点不存在或不属于当前会话的有效祖先");
    count = mark.head ? groups.length - groups.indexOf(mark.head) - 1 : groups.length;
  }
  if (!groups.length || !count) return;
  const batch: Restore = restore ?? {
    type: "restore",
    id: randomUUID(),
    groups: groups.slice(-count),
    command,
  };
  const paths = pathsOf(records, batch.groups);
  const complete = new Map(
    records
      .filter((r) => r.compensates === batch.id && r.phase === "applied")
      .map((r) => [r.relativePath, r]),
  );
  const cleanup = [...paths.values()].flatMap((items) =>
    items.flatMap((item) => Object.values(item.receipt?.createdDirs ?? {})),
  );
  const remaining: Candidate[] = [];
  const conflicts: string[] = [];
  for (const [path, items] of paths) {
    const first = items[0];
    const last = items[items.length - 1];
    let state: Snapshot;
    try {
      state = current(last);
    } catch {
      conflicts.push(`${path} 无法读取或受保护`);
      continue;
    }
    const done = complete.get(path);
    if (done) {
      if (!matchesAfter(done, state)) conflicts.push(`${path} 已恢复后再次变化`);
      continue;
    }
    let virtual = state;
    for (let i = items.length - 1; i >= 0; i--) {
      const item = items[i];
      journal.read(item.before);
      journal.read(item.after);
      if (!matchesAfter(item, virtual)) {
        conflicts.push(
          `${path} 预期 ${digestOf(item.after)}，实际 ${digestOf(virtual.before)}，文件或目录身份不匹配`,
        );
        break;
      }
      virtual = item;
    }
    remaining.push({
      ...state,
      after: first.before,
      afterContent: journal.read(first.before),
      action: "restore",
      rules: first.rules,
      summary: "恢复本轮前的工作树内容",
    });
  }
  if (conflicts.length) conflict(`${conflicts.join("\n")}\n已停止恢复，请使用 /diff 并人工核对`);
  const warnings = external
    .filter((item) => batch.groups.includes(item.runId))
    .map((item) => `未恢复的外部影响 · ${item.description}`);
  const text = [
    `恢复 ${batch.groups.length} 个变更组 · 已恢复 ${complete.size} 项 · 剩余 ${remaining.length} 项`,
    ...[...complete.keys()].map((path) => `已恢复 ${path}`),
    ...remaining.map((change) => preview(change, journal.persistent).preview),
    ...warnings,
  ].join("\n");
  return { batch, cleanup, remaining, warnings, text };
}
