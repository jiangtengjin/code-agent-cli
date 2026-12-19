import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import type { WorkspaceFS } from "../sandbox/workspace.js";
import { generateDiff } from "../utils/diff.js";
import { containsSecret } from "../utils/redact.js";

type Code =
  | "POLICY_DENIED"
  | "CONFLICT"
  | "STATE_ERROR"
  | "EFFECT_UNKNOWN"
  | "TOOL_ERROR"
  | "SANDBOX_UNAVAILABLE";
export class ChangeError extends Error {
  constructor(
    readonly code: Code,
    message: string,
  ) {
    super(message);
  }
}

export function conflict(message: string): never {
  throw new ChangeError("CONFLICT", message);
}
export function digest(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

export type FileVersion =
  | { exists: false }
  | { exists: true; digest: string; blobId: string; size: number; mode: number };
export interface Snapshot {
  relativePath: string;
  rootIdentity: string;
  parentIdentity: string;
  missingDirs: string[];
  beforeIdentity?: string;
  before: FileVersion;
  beforeContent?: string;
}

export interface Candidate extends Snapshot {
  after: FileVersion;
  afterContent?: string;
  action: string;
  /** Only /init and its inverse may touch the root AGENTS.md. */
  rules: boolean;
  summary: string;
}
export interface PreparedChange {
  readonly path: string;
  readonly preview: string;
  readonly binding: string;
  readonly unchanged: boolean;
}

const actions = new Set(["create_file", "write_file", "edit_file", "delete_file"]);
export function isFileMutation(name: string): boolean {
  return actions.has(name);
}

export function fileIdentity(stat: { dev: bigint; ino: bigint }): string {
  return `${stat.dev}:${stat.ino}`;
}

const MAX_BYTES = 1024 * 1024;

function textVersion(
  content: string | undefined,
  mode = process.platform === "win32" ? 0o666 : 0o600,
): FileVersion {
  if (content === undefined) return { exists: false };
  if (
    typeof content !== "string" ||
    Buffer.byteLength(content) > MAX_BYTES ||
    content.includes("\0") ||
    Buffer.from(content).toString("utf8") !== content
  ) {
    throw new ChangeError("TOOL_ERROR", "只支持不超过 1 MiB 的无损 UTF-8 文本");
  }
  if (containsSecret(content)) throw new ChangeError("POLICY_DENIED", "内容含凭据，拒绝展示或备份");
  const hash = digest(content);
  return { exists: true, digest: hash, blobId: hash, size: Buffer.byteLength(content), mode };
}

export function sameVersion(a: FileVersion, b: FileVersion): boolean {
  return a.exists && b.exists ? a.digest === b.digest && a.mode === b.mode : a.exists === b.exists;
}

export function snapshot(workspace: WorkspaceFS, input: string, rules = false): Snapshot {
  const access = rules ? "rules" : "write";
  const path = workspace.check(input, access);
  const root = workspace.root;
  if (path === root || (rules && path !== join(root, "AGENTS.md")))
    throw new ChangeError("POLICY_DENIED", "目标路径受保护");
  const relativePath = relative(root, path).split(sep).join("/");
  if (containsSecret(relativePath)) throw new ChangeError("POLICY_DENIED", "路径含凭据");
  const missingDirs: string[] = [];
  let parent = dirname(path);
  let directory = lstatSync(parent, { bigint: true, throwIfNoEntry: false });
  while (!directory && parent !== root) {
    missingDirs.unshift(relative(root, parent).split(sep).join("/"));
    parent = dirname(parent);
    directory = lstatSync(parent, { bigint: true, throwIfNoEntry: false });
  }
  if (!directory?.isDirectory()) conflict("目标的父目录不可用");
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  let beforeContent: string | undefined;
  let before: FileVersion = { exists: false };
  if (stat) {
    if (!stat.isFile() || stat.size > MAX_BYTES || !(stat.mode & 0o200n) || stat.mode & 0o7000n) {
      throw new ChangeError("TOOL_ERROR", "只支持不超过 1 MiB 的可写普通文本文件");
    }
    const bytes = workspace.read(path, access);
    beforeContent = bytes.toString("utf8");
    if (!Buffer.from(beforeContent).equals(bytes))
      throw new ChangeError("TOOL_ERROR", "文件非无损 UTF-8 文本，不能编辑");
    before = textVersion(beforeContent, Number(stat.mode & 0o777n));
    if (fileIdentity(lstatSync(path, { bigint: true })) !== fileIdentity(stat))
      conflict("读取时目标文件被替换");
  }
  return {
    relativePath,
    rootIdentity: fileIdentity(lstatSync(root, { bigint: true })),
    parentIdentity: fileIdentity(directory),
    missingDirs,
    before,
    beforeContent,
    beforeIdentity: stat ? fileIdentity(stat) : undefined,
  };
}

function edit(text: string, args: Record<string, unknown>) {
  const { oldString, newString, occurrence, replaceAll } = args;
  if (
    typeof oldString !== "string" ||
    !oldString ||
    typeof newString !== "string" ||
    (occurrence !== undefined &&
      (typeof occurrence !== "number" || !Number.isSafeInteger(occurrence) || occurrence < 1)) ||
    (replaceAll !== undefined && typeof replaceAll !== "boolean") ||
    (occurrence !== undefined && replaceAll === true)
  ) {
    throw new ChangeError(
      "TOOL_ERROR",
      "oldString 不能为空，occurrence 从 1 开始且与 replaceAll: true 互斥",
    );
  }
  const indexes: number[] = [];
  const locations: string[] = [];
  let line = 1;
  let lastBreak = -1;
  let from = 0;
  for (
    let i = text.indexOf(oldString);
    i !== -1;
    i = text.indexOf(oldString, i + oldString.length)
  ) {
    if (locations.length < 50) {
      for (; from < i; from++)
        if (text[from] === "\n") {
          line++;
          lastBreak = from;
        }
      locations.push(`${line}:${i - lastBreak}`);
    }
    indexes.push(i);
  }
  if (!indexes.length) conflict("未找到匹配的文本");
  const candidates = locations.join("、") + (locations.length < indexes.length ? "…" : "");
  const summary = `命中 ${indexes.length} 处 (行:列 ${candidates})`;
  if (!replaceAll && occurrence === undefined && indexes.length !== 1)
    conflict(`${summary}，请指定 occurrence 或 replaceAll: true`);
  const target = Number(occurrence ?? 1);
  if (target > indexes.length) conflict(`${summary}，occurrence 超出范围`);
  const count = replaceAll ? indexes.length : 1;
  if (text.length + count * (newString.length - oldString.length) > MAX_BYTES)
    throw new ChangeError("TOOL_ERROR", "替换后文件过大");
  const pos = indexes[target - 1];
  // Replacement text may contain $&, $1 or other substitution patterns. Always insert it literally.
  const content = replaceAll
    ? text.replaceAll(oldString, () => newString)
    : text.slice(0, pos) + newString + text.slice(pos + oldString.length);
  return { content, summary: `${summary}，替换${replaceAll ? "全部" : `第 ${target} 处`}` };
}

function countLines(text: string | undefined) {
  return text ? (text.match(/\n/g)?.length ?? 0) + (text.endsWith("\n") ? 0 : 1) : 0;
}

export function propose(
  state: Snapshot,
  action: string,
  args: Record<string, unknown>,
  rules = false,
): Candidate {
  if (!isFileMutation(action)) throw new ChangeError("POLICY_DENIED", "未知文件动作");
  const { beforeContent: old, before, missingDirs } = state;
  let afterContent: string | undefined;
  let summary: string;
  if (action === "edit_file") {
    if (old === undefined) conflict("待编辑文件不存在");
    ({ content: afterContent, summary } = edit(old, args));
  } else if (action === "delete_file") {
    if (!before.exists) conflict("待删除文件不存在");
    summary = `删除普通文件 (${before.size} 字节)，可从本次备份恢复内容`;
  } else {
    if (action === "create_file" && before.exists) conflict("同名文件已存在，禁止创建时覆盖");
    if (typeof args.content !== "string")
      throw new ChangeError("TOOL_ERROR", "必须提供字符串 content");
    afterContent = args.content;
    if (old?.startsWith("\ufeff") && !afterContent.startsWith("\ufeff"))
      afterContent = `\ufeff${afterContent}`;
    summary = before.exists ? "整文件覆盖" : "排他新建";
    if (missingDirs.length) summary += `，将新建目录 ${missingDirs.join("、")}`;
  }
  const after = textVersion(afterContent, before.exists ? before.mode : undefined);
  summary += ` · ${countLines(old)} → ${countLines(afterContent)} 行`;
  return { ...state, action, rules, after, afterContent, summary };
}

export function preview(candidate: Candidate, persistent: boolean): PreparedChange {
  const { beforeContent, afterContent, summary, ...metadata } = candidate;
  const path = candidate.relativePath;
  const unchanged = sameVersion(metadata.before, metadata.after);
  const diff = generateDiff(beforeContent, afterContent, path);
  return Object.freeze({
    path,
    unchanged,
    binding: digest(JSON.stringify(metadata)),
    preview: [
      persistent ? "" : "仅内存备份，退出后不可恢复",
      `${path} · ${summary}`,
      unchanged ? "无变化" : diff,
    ]
      .filter(Boolean)
      .join("\n"),
  });
}
