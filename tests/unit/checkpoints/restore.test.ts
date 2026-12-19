import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChangeStore } from "../../../src/checkpoints/index.js";

const approve = async () => true;
let base: string;
let root: string;
let storageDir: string;
let journal: string;
let store: ChangeStore;
const open = (sessionId = "s") => new ChangeStore({ root, storageDir, sessionId });
const file = (name: string) => join(root, name);
const read = (name: string) => readFile(file(name), "utf8");
const write = (name: string, content: string) => writeFile(file(name), content);
const change = async (runId: string, path: string, content?: string) => {
  const action = content === undefined ? "delete_file" : "write_file";
  const prepared = await store.prepare(action, { path, content });
  const result = await store.commit(prepared, { runId, callId: randomUUID() });
  expect(result.success).toBe(true);
  return result.changeId as string;
};

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "变更 恢复 "));
  root = join(base, "仓库 A");
  storageDir = join(base, "会话");
  journal = join(storageDir, "sessions", "s", "changes", "journal.jsonl");
  await mkdir(root);
  store = open();
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe.runIf(process.platform === "win32")("按会话归属、变更组和检查点恢复", () => {
  it.each(["undo", "restore"])(
    "实际 Git 暂存区与用户工作树不受影响 (%s)",
    async (operation) => {
      const git = (...args: string[]) =>
        execFileSync("git", args, {
          cwd: root,
          windowsHide: true,
          encoding: "utf8",
          env: {
            PATH: process.env.PATH,
            SystemRoot: process.env.SystemRoot,
            HOME: base,
            USERPROFILE: base,
            GIT_CONFIG_NOSYSTEM: "1",
          },
        });
      git("init", "-q");
      await write("login.ts", "S");
      git("add", "--", "login.ts");
      const staged = git("diff", "--cached");
      expect(staged).toContain("+S");
      const user = "\ufeffU\r\na\nb";
      await write("login.ts", user);
      await write("old.test.ts", "O");
      await write("other.ts", "untouched");
      const before = git("status", "--porcelain");
      const id = (await store.command("/checkpoint 起点")).split(" ")[1];
      expect(await open().command("/checkpoint list")).toContain(id);
      const a = await change("G1", "login.ts", "A");
      const b = await change("G1", "login.ts", "B");
      await change("G1", "new.test.ts", "N");
      const c = await change("G2", "login.ts", "C");
      await change("G2", "old.test.ts");
      await store.recordExternal("G2", "外部服务请求");
      store = open();
      await store.checkApplied([a, b, c]);
      const diff = await store.command("/diff G1");
      expect(diff).toContain("+\ufeffB");
      expect(diff).not.toContain("+\ufeffA");
      expect(diff).toContain("已偏离");
      await expect(open("fork").command(`/restore ${id}`, approve)).rejects.toMatchObject({
        code: "CONFLICT",
      });
      expect(await open("fork").command("/undo", approve)).toContain("暂无");
      expect(await store.command("/undo", async () => false)).toContain("未执行");
      expect(await read("login.ts")).toBe("\ufeffC");

      if (operation === "undo") {
        const result = await store.command("/undo", async (preview) => {
          expect(preview).toContain("+\ufeffB");
          expect(preview).toContain("+O");
          return true;
        });
        expect(result).toContain("未恢复的外部影响");
        expect(await read("login.ts")).toBe("\ufeffB");
        expect(await read("old.test.ts")).toBe("O");
        await expect(open().checkApplied([c])).rejects.toMatchObject({ code: "CONFLICT" });
        await open().checkApplied([a, b]);
        await open().command("/undo", approve);
      } else {
        await write("login.ts", "D");
        const confirm = vi.fn(approve);
        await expect(store.command(`/restore ${id}`, confirm)).rejects.toMatchObject({
          code: "CONFLICT",
        });
        await expect(store.checkApplied([b])).rejects.toMatchObject({ code: "CONFLICT" });
        expect(confirm).not.toHaveBeenCalled();
        await expect(read("old.test.ts")).rejects.toMatchObject({ code: "ENOENT" });
        expect(await read("new.test.ts")).toBe("N");
        expect(await read("login.ts")).toBe("D");
        await write("login.ts", "\ufeffC");
        await store.command(`/restore ${id}`, approve);
      }
      expect(await read("login.ts")).toBe(user);
      await expect(read("new.test.ts")).rejects.toMatchObject({ code: "ENOENT" });
      expect(await read("old.test.ts")).toBe("O");
      expect(await read("other.ts")).toBe("untouched");
      expect(git("diff", "--cached")).toBe(staged);
      expect(git("status", "--porcelain")).toBe(before);
      expect(await open().command("/undo", approve)).toContain("暂无");
    },
    45000,
  );

  it("删除后逆向重建的文件可再次回退，外部替换的同内容文件不可以", async () => {
    await change("G1", "dir/new", "new");
    await change("G2", "dir/new");
    await store.command("/undo", approve);
    expect(await read("dir/new")).toBe("new");
    await open().command("/undo", approve);
    expect(await readdir(root)).toEqual([]);
    await change("G3", "file", "F");
    await rename(file("file"), file("user"));
    await write("file", "F");
    await expect(store.command("/undo", approve)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await read("file")).toBe("F");
  }, 30000);

  it("审批后换成 junction 时保持两个工作区的文件不变，非空目录不清理", async () => {
    const other = join(base, "仓库 B");
    await mkdir(other);
    await mkdir(file("dir"));
    await write("dir/a", "A");
    await writeFile(join(other, "a"), "B");
    const prepared = await store.prepare("write_file", { path: "dir/a", content: "changed" });
    await rename(file("dir"), file("original"));
    await symlink(other, file("dir"), "junction");
    await expect(store.commit(prepared, { runId: "g", callId: "c" })).rejects.toMatchObject({
      code: "POLICY_DENIED",
    });
    expect(await readFile(join(other, "a"), "utf8")).toBe("B");
    expect(await read("original/a")).toBe("A");
    await change("g1", "created/own", "own");
    await write("created/other", "保留");
    await store.command("/undo", approve);
    expect(await read("created/other")).toBe("保留");
    await expect(read("created/own")).rejects.toMatchObject({ code: "ENOENT" });
    await expect(
      new ChangeStore({ root: other, sessionId: "s", storageDir }).command("/undo", approve),
    ).rejects.toMatchObject({ code: "STATE_ERROR" });
  }, 15000);

  it("确认期间被替换时整批零写入，删除的备份拒绝恢复", async () => {
    await change("run", "a", "A");
    await change("run", "b", "B");
    await expect(
      store.command("/undo", async () => {
        await write("b", "changed");
        return true;
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await read("a")).toBe("A");
    await write("b", "B");
    await rm(join(storageDir, "sessions", "s", "changes", "blobs"), {
      recursive: true,
      force: true,
    });
    await expect(open().command("/undo", approve)).rejects.toMatchObject({ code: "STATE_ERROR" });
    expect(await read("a")).toBe("A");
    expect(await read("b")).toBe("B");
  }, 15000);

  it("补偿中断后冻结变更头，复核磁盘和二次批准后完成剩余项", async () => {
    await change("run", "a", "A");
    await change("run", "b", "B");
    const controller = new AbortController();
    const interrupted = new ChangeStore({
      root,
      sessionId: "s",
      storageDir,
      guard: async (path) => {
        if (path.endsWith("b") && !(await stat(file("a")).catch(() => false))) controller.abort();
      },
    });
    await expect(interrupted.command("/undo", approve, controller.signal)).rejects.toThrow();
    expect(await readdir(root)).toEqual(["b"]);
    expect((await open().reconcile()).join("\n")).toContain("恢复中断");
    await expect(change("new", "c", "C")).rejects.toMatchObject({ code: "CONFLICT" });
    await open().command("/undo", async (text) => {
      expect(text).toContain("已恢复 a");
      expect(text).toContain("剩余 1 项");
      return true;
    });
    expect(await readdir(root)).toEqual([]);
  }, 30000);

  it.each(["prepared", "committed", "reserved"])(
    "重启不重放，按凭证识别孤立日志 %s",
    async (phase) => {
      await write("a", "A");
      const id = await change("run", "a", "B");
      const log = (await readFile(journal, "utf8")).trimEnd().split("\n");
      const at = log.findIndex((row) => JSON.parse(row).event.type === phase);
      expect(at).toBeGreaterThanOrEqual(0);
      await writeFile(journal, `${log.slice(0, at + 1).join("\n")}\n`);
      if (phase === "prepared") await write("a", "A");
      const recovered = open();
      const lines = (await recovered.reconcile()).join("\n");
      expect(lines).toContain(
        phase === "prepared" ? "未生效" : phase === "committed" ? "已生效" : "待核对",
      );
      expect(await read("a")).toBe(phase === "prepared" ? "A" : "B");
      if (phase === "reserved") {
        await expect(recovered.command("/checkpoint")).rejects.toMatchObject({
          code: "EFFECT_UNKNOWN",
        });
        const cmd = `/reconcile ${id} applied`;
        expect(await recovered.command(cmd, async () => false)).toContain("暂不处理");
        expect(await recovered.command(cmd, approve)).toContain("已人工确认生效");
        expect((await open().reconcile()).join("\n")).toContain("已人工确认生效");
        await expect(open().command(cmd, approve)).rejects.toMatchObject({ code: "CONFLICT" });
        expect(await open().command("/undo", approve)).toContain("暂无");
        expect(await read("a")).toBe("B");
      }
    },
    15000,
  );

  it("内存撤销仅在当前实例有效，/init 合并现有规则可预览并回退", async () => {
    store = new ChangeStore({ root, sessionId: "s" });
    await write("AGENTS.md", "用户规则");
    await store.command("/init", async (preview) => {
      expect(preview).toContain("合并");
      expect(preview).toContain("退出后不可恢复");
      return true;
    });
    expect(await read("AGENTS.md")).toContain("用户规则");
    expect(await read("AGENTS.md")).toContain("项目协作约定");
    await store.command("/undo", approve);
    expect(await read("AGENTS.md")).toEqual("用户规则");
    await expect(stat(storageDir)).rejects.toMatchObject({ code: "ENOENT" });
  }, 15000);
});

it("日志目录不可写时拒绝提交，保持文件原件", async () => {
  await write("file", "original");
  await writeFile(storageDir, "阻塞目录创建");
  await expect(change("g", "file", "new")).rejects.toMatchObject({ code: "STATE_ERROR" });
  expect(await read("file")).toBe("original");
});
