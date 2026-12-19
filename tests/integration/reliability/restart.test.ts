import { mkdtemp, readFile, rm, statfs, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "jsonc-parser";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SessionStore } from "../../../src/session/store.js";
import { fakeKey, offlineCLI } from "./offline-cli.js";

let f: Awaited<ReturnType<typeof offlineCLI>>;
beforeEach(async () => {
  f = await offlineCLI();
});
afterEach(async () => {
  await f?.dispose();
});

describe("R16 构建产物配置向导", { timeout: 30000 }, () => {
  const extra = {
    mcpServers: { local: { command: "node", args: ["server.js"] } },
    costGuard: { monthlyBudget: 123 },
    sessions: { includePromptSessions: true },
    agents: { enabled: false },
  };
  const original = JSON.stringify(
    { ...extra, model: { provider: "ollama", model: "before" } },
    null,
    2,
  ).replace("{", "{\n// 保留已有说明");
  it("切换厂商并选择回环服务公布的模型，保留其他配置和注释，不保存临时凭据", async () => {
    await writeFile(f.configPath, original);
    f.replies.push({ models: ["fixture-v2"] });
    const result = await f.run(["init"], {
      stdin: ["5", f.model.baseUrl, fakeKey, "1", "y", ""].join("\n"),
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("配置完成");
    expect(f.requests).toHaveLength(1);
    expect(f.requests[0].url).toContain("/models");
    const text = await readFile(f.configPath, "utf8");
    expect(text).toContain("// 保留已有说明");
    expect(text + result.stdout + result.stderr).not.toContain(fakeKey);
    expect(parse(text)).toMatchObject({
      ...extra,
      model: { provider: "custom", model: "fixture-v2" },
    });
  });
  it("拒绝保存、非回环 HTTP 地址和非法 JSONC 都不覆盖原文件", async () => {
    await writeFile(f.configPath, original);
    f.replies.push({ status: 401 });
    const cancel = await f.run(["init"], {
      stdin: ["5", f.model.baseUrl, fakeKey, "manual-model", "n", ""].join("\n"),
    });
    expect(cancel.stdout).toContain("输入模型名");
    expect(cancel.stdout).not.toContain(fakeKey);
    expect(await readFile(f.configPath, "utf8")).toBe(original);
    const invalid = await f.run(["init"], {
      stdin: "5\nhttp://invalid.example/v1\n\ninvalid\ny\n",
    });
    expect(invalid.stderr).toMatch(/HTTPS|地址|端点/i);
    expect(await readFile(f.configPath, "utf8")).toBe(original);
    const bad = `${original}\n{`;
    await writeFile(f.configPath, bad);
    const broken = await f.run(["init"], { stdin: "4\ntest\ny\n" });
    expect(broken.stderr).toContain("配置文件解析错误");
    expect(await readFile(f.configPath, "utf8")).toBe(bad);
    expect(f.requests).toHaveLength(1);
  });
});

it(
  "R07/R14 第二步收到请求时强制终止真实 CLI，重启不重放，显式继续只重试第二步",
  { timeout: 60000 },
  async () => {
    const steps = ["步骤甲", "步骤乙", "步骤丙"].map((title) => ({ title, prompt: title }));
    f.replies.push(
      { content: JSON.stringify({ summary: "中断测试", steps }) },
      { content: "甲完成" },
      { terminate: true },
      { content: "乙完成" },
      { content: "丙完成" },
    );
    expect((await f.run([...f.prompt, "--mode", "plan"])).code).toBe(4);
    const store = new SessionStore(f.storePath);
    const [{ id }] = await store.listSessions();
    const resume = ["resume", id];
    const interrupted = await f.run(resume, { stdin: "确认\n" });
    expect(interrupted.terminated).toBe(true);
    expect(f.requests).toHaveLength(3);
    const state = await store.loadSession(id);
    expect(state?.status).toBe("interrupted");
    expect(state?.pendingPlan?.steps.map((s) => s.status)).toEqual([
      "done",
      "interrupted",
      "pending",
    ]);
    expect((await f.run(resume, { stdin: "" })).code).toBe(0);
    expect(f.requests).toHaveLength(3);
    const result = await f.run(resume, { stdin: "继续\n" });
    expect(result.code, result.stderr).toBe(0);
    expect(f.requests.slice(1).map((r) => JSON.parse(r.payload).messages.at(-1).content)).toEqual([
      "步骤甲",
      "步骤乙",
      "步骤乙",
      "步骤丙",
    ]);
    expect((await store.loadSession(id))?.lastRun?.outcome.kind).toBe("completed");
  },
);

const volume = process.env.PHASE4_SMALL_TMPFS;
it.skipIf(!volume)(
  "R14 真实小容量 tmpfs 写满后旧会话可读，释放空间后恢复写入",
  { timeout: 60000 },
  async () => {
    if (!volume) throw new Error("需要独立小容量 tmpfs");
    const stats = await statfs(volume);
    // 只允许独立的 Linux 测试挂载点，绝不能填满宿主文件系统。
    if (
      process.platform !== "linux" ||
      stats.type !== 0x01021994 ||
      stats.blocks * stats.bsize > 2 * 1024 * 1024 ||
      stats.blocks < 1
    )
      throw new Error("不符合测试盘限制");
    const root = await mkdtemp(join(volume, "phase4-"));
    try {
      await writeFile(
        f.configPath,
        JSON.stringify({ model: f.model, sessions: { storePath: root, enabled: true } }),
      );
      f.replies.push({ content: "写满前" }, { content: "释放空间后" });
      const first = await f.run(f.prompt);
      expect(first.code, first.stderr).toBe(0);
      const store = new SessionStore(root);
      const [{ id }] = await store.listSessions();
      const path = join(root, "sessions", id, "state.json");
      const before = await readFile(path);
      const filler = join(root, "fill");
      await expect(
        writeFile(filler, Buffer.alloc(2 * 1024 * 1024, 65), { flag: "wx" }),
      ).rejects.toMatchObject({ code: "ENOSPC" });
      expect((await statfs(root)).bavail).toBe(0);
      const full = await f.run(f.prompt);
      expect(full.code, full.stderr).toBe(1);
      expect(full.stdout).toBe("");
      expect(full.stderr).toContain("STATE_ERROR");
      expect(f.requests).toHaveLength(1);
      expect(await readFile(path)).toEqual(before);
      await unlink(filler);
      expect((await store.loadSession(id))?.lastRun?.outcome.kind).toBe("completed");
      const next = await f.run(["resume", id], { stdin: "检查释放空间\n" });
      expect(next.code, next.stderr).toBe(0);
      expect(f.requests).toHaveLength(2);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
