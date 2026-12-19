import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ChangeStore, type PreparedChange } from "../../../src/checkpoints/index.js";
import {
  createFileTool,
  deleteFileTool,
  editFileTool,
  listDirTool,
  readFileTool,
  writeFileTool,
} from "../../../src/tools/built-in/file.js";

describe("read_file tool", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "test-"));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("应该读取文件内容", async () => {
    const filePath = path.join(tempDir, "test.txt");
    await fs.writeFile(filePath, "Hello\nWorld\nTest");

    const result = await readFileTool.execute(
      { path: filePath },
      { cwd: tempDir, callId: "test", signal: new AbortController().signal },
    );

    expect(result.success).toBe(true);
    expect(result.data).toEqual({
      content: "Hello\nWorld\nTest",
      totalLines: 3,
      startLine: 1,
      endLine: 3,
    });
  });

  it("应该支持行范围", async () => {
    const filePath = path.join(tempDir, "test.txt");
    await fs.writeFile(filePath, "Line1\nLine2\nLine3\nLine4\nLine5");

    const result = await readFileTool.execute(
      { path: filePath, offset: 2, limit: 2 },
      { cwd: tempDir, callId: "test", signal: new AbortController().signal },
    );

    expect(result.success).toBe(true);
    expect(result.data).toEqual({
      content: "Line2\nLine3",
      totalLines: 5,
      startLine: 2,
      endLine: 3,
    });
  });

  it("应该处理文件不存在的情况", async () => {
    const result = await readFileTool.execute(
      { path: "missing.ts" },
      { cwd: tempDir, callId: "test", signal: new AbortController().signal },
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain("读取文件失败");
    expect(result.code).toBe("TOOL_ERROR");
  });

  it("应该有正确的工具定义", () => {
    expect(readFileTool.name).toBe("read_file");
    expect(readFileTool.description).toBe("读取指定文件的内容，支持行范围");
    expect(readFileTool.requiresConfirm).toBe(false);
  });
});

describe("list_dir tool", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "test-"));

    await fs.writeFile(path.join(tempDir, "file1.txt"), "content1");
    await fs.writeFile(path.join(tempDir, "file2.txt"), "content2");
    await fs.mkdir(path.join(tempDir, "subdir"));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("应该列出目录内容", async () => {
    const result = await listDirTool.execute(
      { path: tempDir },
      { cwd: tempDir, callId: "test", signal: new AbortController().signal },
    );

    expect(result.success).toBe(true);
    expect(result.data.entries).toHaveLength(3);
    expect(result.data.count).toBe(3);

    const names = result.data.entries.map((e: { name: string }) => e.name).sort();
    expect(names).toEqual(["file1.txt", "file2.txt", "subdir"]);

    const types = result.data.entries.map((e: { type: string }) => e.type).sort();
    expect(types).toEqual(["directory", "file", "file"]);
  });

  it("应该支持递归深度", async () => {
    await fs.writeFile(path.join(tempDir, "subdir", "nested.txt"), "nested");

    const result = await listDirTool.execute(
      { path: tempDir, depth: 1 },
      { cwd: tempDir, callId: "test", signal: new AbortController().signal },
    );

    expect(result.success).toBe(true);
    expect(result.data.entries).toHaveLength(4);
    expect(result.data.entries.some((e: { name: string }) => e.name === "nested.txt")).toBe(true);
  });

  it("应该支持模式过滤", async () => {
    const result = await listDirTool.execute(
      { path: tempDir, pattern: "*.txt" },
      { cwd: tempDir, callId: "test", signal: new AbortController().signal },
    );

    expect(result.success).toBe(true);
    expect(result.data.entries).toHaveLength(2);
    expect(result.data.entries.every((e: { name: string }) => e.name.endsWith(".txt"))).toBe(true);
  });

  it("应该处理目录不存在的情况", async () => {
    const result = await listDirTool.execute(
      { path: "/nonexistent/dir" },
      { cwd: tempDir, callId: "test", signal: new AbortController().signal },
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain("列出目录失败");
  });

  it("应该有正确的工具定义", () => {
    expect(listDirTool.name).toBe("list_dir");
    expect(listDirTool.requiresConfirm).toBe(false);
  });
});

describe("受管文件工具", () => {
  let tempDir: string;
  let store: ChangeStore;
  let pathName: string;
  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "文件 预览 "));
    pathName = path.join(tempDir, "test.txt");
    store = new ChangeStore({ root: tempDir, sessionId: "test" });
  });
  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });
  const edit = (args: Record<string, unknown>) =>
    store.prepare(editFileTool.name, { path: pathName, oldString: "a", newString: "c", ...args });
  const commit = (preview: PreparedChange) =>
    store.commit(preview, { runId: "run", callId: "call" });

  it("必须通过预览及审批路径，裸调用不可修改", async () => {
    for (const tool of [editFileTool, writeFileTool, createFileTool, deleteFileTool]) {
      expect(tool.requiresConfirm).toBe(true);
      expect(await tool.execute({ path: pathName, content: "x" })).toMatchObject({
        success: false,
        code: "APPROVAL_REQUIRED",
      });
    }
    expect(await fs.readdir(tempDir)).toEqual([]);
  });

  it("默认仅允许唯一命中，列出候选位置并拒绝无效范围", async () => {
    await fs.writeFile(pathName, "a\nb a\na");
    await expect(edit({})).rejects.toThrow("1:1、2:3、3:1");
    await expect(edit({ occurrence: 4 })).rejects.toThrow("超出范围");
    await expect(edit({ occurrence: 2, replaceAll: true })).rejects.toThrow("互斥");
    await expect(edit({ oldString: "" })).rejects.toThrow("不能为空");
    await expect(edit({ oldString: "X" })).rejects.toThrow("未找到匹配的文本");
    expect(await fs.readFile(pathName, "utf8")).toBe("a\nb a\na");
  });

  it("拒绝同名创建、目录删除、二进制文件和目标越界", async () => {
    await fs.writeFile(pathName, "data");
    await expect(
      store.prepare("create_file", { path: pathName, content: "overwrite" }),
    ).rejects.toThrow("同名文件");
    expect(await fs.readFile(pathName, "utf8")).toBe("data");
    await expect(store.prepare("delete_file", { path: tempDir })).rejects.toMatchObject({
      code: "POLICY_DENIED",
    });
    await fs.writeFile(pathName, Buffer.from([0xc3, 0x28]));
    await expect(store.prepare("delete_file", { path: pathName })).rejects.toThrow("UTF-8");
    await expect(
      store.prepare("write_file", { path: "../outside", content: "x" }),
    ).rejects.toMatchObject({ code: "POLICY_DENIED" });
    await expect(
      store.prepare("write_file", { path: "AGENTS.md", content: "x" }),
    ).rejects.toMatchObject({ code: "POLICY_DENIED" });
  });

  it("审批期间内容改变则旧批准作废", async () => {
    await fs.writeFile(pathName, "a");
    const prepared = await edit({});
    expect(prepared.preview).toContain("退出后不可恢复");
    await fs.writeFile(pathName, "b");
    await expect(commit(prepared)).rejects.toMatchObject({ code: "CONFLICT" });
    await fs.writeFile(pathName, "a");
    await expect(commit(prepared)).rejects.toThrow("过期");
    expect(await fs.readFile(pathName, "utf8")).toBe("a");
    const result = await commit(await edit({ newString: "a" }));
    expect(result.data).toMatchObject({ status: "unchanged" });
    expect(result.changeId).toBeUndefined();
  });

  it.runIf(process.platform === "win32")(
    "唯一替换、显式全替换和 occurrence 均按字面量，保留 BOM 与混合换行",
    async () => {
      await fs.writeFile(pathName, "\ufeffa\r\nb a\na");
      await commit(await edit({ occurrence: 2, newString: "$&$1" }));
      expect(await fs.readFile(pathName, "utf8")).toBe("\ufeffa\r\nb $&$1\na");
      await commit(await edit({ replaceAll: true }));
      expect(await fs.readFile(pathName, "utf8")).toBe("\ufeffc\r\nb $&$1\nc");
      const result = await commit(await edit({ oldString: "b", newString: "Hello TypeScript" }));
      expect(result.metadata?.diff).toContain("+Hello TypeScript");
      expect(await fs.readFile(pathName, "utf8")).toBe("\ufeffc\r\nHello TypeScript $&$1\nc");
    },
    20000,
  );

  it.runIf(process.platform === "win32")(
    "预览不建目录，批准后可排他创建、整文件覆盖和删除",
    async () => {
      const file = path.join(tempDir, "subdir", "new.txt");
      const prepared = await store.prepare(createFileTool.name, { path: file, content: "Hello" });
      expect(prepared.preview).toContain("新建目录 subdir");
      expect(await fs.readdir(tempDir)).toEqual([]);
      await commit(prepared);
      expect(await fs.readFile(file, "utf8")).toBe("Hello");
      const overwrite = await store.prepare(writeFileTool.name, { path: file, content: "World" });
      expect(overwrite.preview).toContain("整文件覆盖");
      await commit(overwrite);
      expect(await fs.readFile(file, "utf8")).toBe("World");
      const removal = await store.prepare(deleteFileTool.name, { path: file });
      expect(removal.preview).toContain("-World");
      await commit(removal);
      await expect(fs.stat(file)).rejects.toMatchObject({ code: "ENOENT" });
    },
    20000,
  );
});
