import { readdirSync } from "node:fs";
import { join } from "node:path";
import micromatch from "micromatch";
import { WorkspaceFS, verifyPattern } from "../../sandbox/workspace.js";
import type { ToolDefinition, ToolResult } from "../../types/tool.js";

const filePath = { type: "string", description: "工作区内文件路径" };
const content = { type: "string", description: "文件内容" };

function failure(label: string, error: unknown): ToolResult {
  const code =
    error instanceof Error && "code" in error && error.code === "POLICY_DENIED"
      ? "POLICY_DENIED"
      : "TOOL_ERROR";
  return {
    success: false,
    code,
    error: `${label}失败: ${error instanceof Error ? error.message : String(error)}`,
  };
}

export const readFileTool: ToolDefinition = {
  name: "read_file",
  description: "读取指定文件的内容，支持行范围",
  parameters: {
    type: "object",
    properties: {
      path: filePath,
      offset: { type: "integer", minimum: 1, description: "起始行号（从1开始）" },
      limit: { type: "integer", minimum: 1, description: "读取行数" },
    },
    required: ["path"],
  },
  requiresConfirm: false,
  async execute(args, context) {
    try {
      const offset = Number(args.offset ?? 1);
      const limit = Number(args.limit ?? Number.MAX_SAFE_INTEGER);
      if (
        typeof args.path !== "string" ||
        !Number.isSafeInteger(offset) ||
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        offset < 1
      )
        throw new Error("路径或行范围无效");
      const workspace = new WorkspaceFS(context?.cwd);
      const lines = workspace.read(args.path).toString("utf8").split("\n");
      const endLine = Math.min(lines.length, offset + limit - 1);
      return {
        success: true,
        data: {
          content: lines.slice(offset - 1, endLine).join("\n"),
          totalLines: lines.length,
          startLine: offset,
          endLine,
        },
      };
    } catch (error) {
      return failure("读取文件", error);
    }
  },
};

// The dispatcher, not a raw .execute(args), owns the approved immutable candidate.
async function requirePreview(): Promise<ToolResult> {
  return {
    success: false,
    code: "APPROVAL_REQUIRED",
    status: "denied",
    effect: "none",
    error: "文件变更须经受管预览和审批",
  };
}
export const editFileTool: ToolDefinition = {
  name: "edit_file",
  description: "精确编辑文件内容（搜索替换）",
  parameters: {
    type: "object",
    properties: {
      path: filePath,
      oldString: { type: "string", minLength: 1, description: "非空原始文本，默认要求唯一命中" },
      newString: { type: "string", description: "按字面量插入的新文本" },
      occurrence: {
        type: "integer",
        minimum: 1,
        description: "仅替换第几处，从 1 开始，与 replaceAll: true 互斥",
      },
      replaceAll: { type: "boolean", description: "显式替换所有不重叠的命中" },
    },
    required: ["path", "oldString", "newString"],
    additionalProperties: false,
  },
  requiresConfirm: true,
  execute: requirePreview,
};

function wholeFile(name: string, description: string): ToolDefinition {
  return {
    name,
    description,
    parameters: {
      type: "object",
      properties: { path: filePath, content },
      required: ["path", "content"],
      additionalProperties: false,
    },
    requiresConfirm: true,
    execute: requirePreview,
  };
}

export const writeFileTool = wholeFile("write_file", "写入或整文件覆盖");
export const createFileTool = wholeFile("create_file", "新建文件和缺失目录，拒绝同名覆盖");
export const deleteFileTool: ToolDefinition = {
  name: "delete_file",
  description: "删除可备份的普通文件",
  parameters: {
    type: "object",
    properties: { path: filePath },
    required: ["path"],
    additionalProperties: false,
  },
  requiresConfirm: true,
  execute: requirePreview,
};

export const listDirTool: ToolDefinition = {
  name: "list_dir",
  description: "列出目录内容，支持递归深度和模式过滤",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "目录路径" },
      depth: { type: "integer", minimum: 0, description: "递归深度（默认0，仅列出当前目录）" },
      pattern: { type: "string", description: "文件名过滤模式（支持通配符）" },
    },
    required: ["path"],
  },
  requiresConfirm: false,
  async execute(args, context) {
    try {
      const workspace = new WorkspaceFS(context?.cwd);
      const depth = Number(args.depth ?? 0);
      if (typeof args.path !== "string" || !Number.isSafeInteger(depth) || depth < 0)
        throw new Error("路径或深度无效");
      const pattern = String(args.pattern ?? "*");
      verifyPattern(pattern);
      const matches = micromatch.matcher(pattern, { dot: true, nonegate: true });
      const entries: { name: string; type: string; path: string }[] = [];
      function walk(dir: string, remaining: number) {
        for (const item of readdirSync(workspace.check(dir), { withFileTypes: true })) {
          context?.signal.throwIfAborted();
          const path = join(dir, item.name);
          const directory = item.isDirectory();
          try {
            if (directory) workspace.check(path);
            else workspace.read(path);
          } catch {
            continue;
          }
          if (matches(item.name))
            entries.push({ name: item.name, type: directory ? "directory" : "file", path });
          if (directory && remaining > 0) walk(path, remaining - 1);
        }
      }
      walk(workspace.check(args.path), depth);
      return { success: true, data: { entries, count: entries.length } };
    } catch (error) {
      return failure("列出目录", error);
    }
  },
};
