import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ChangeStore } from "../../../src/checkpoints/index.js";

const worker = "tests/integration/reliability/transaction-worker";
const env = (home: string) => ({
  SystemRoot: process.env.SystemRoot,
  USERPROFILE: home,
  HOME: home,
  TMP: home,
  TEMP: home,
});

describe.runIf(process.platform === "win32")("R14 文件事务强制终止与恢复", () => {
  let base: string;
  beforeAll(async () => {
    base = await mkdtemp(join(tmpdir(), "r14-"));
    // 编译独立工作进程，避免把 Vitest 的配置和环境变量带入写入进程。
    execFileSync(
      process.execPath,
      [
        createRequire(import.meta.url).resolve("typescript/bin/tsc"),
        "--noCheck",
        "--target",
        "es2022",
        "--module",
        "commonjs",
        "--rootDir",
        ".",
        "--outDir",
        base,
        `${worker}.ts`,
      ],
      { env: env(base), windowsHide: true, timeout: 25_000 },
    );
  }, 30_000);
  afterAll(async () => {
    if (base) await rm(base, { recursive: true, force: true, maxRetries: 3 });
  });

  it.each(["prepared", "committed", "restore"])(
    "%s 中断后只核对磁盘，不盲目重放",
    async (stage) => {
      const cwd = join(base, stage);
      const root = join(cwd, "workspace");
      const storageDir = join(cwd, "storage");
      const open = () => new ChangeStore({ root, storageDir, sessionId: "r14" });
      const files = ["a.txt", "b.txt"].map((name) => join(root, name));
      const contents = () => Promise.all(files.map((file) => readFile(file, "utf8")));
      await mkdir(root, { recursive: true });
      await Promise.all(files.map((file) => writeFile(file, "original")));
      const child = spawn(process.execPath, [join(base, `${worker}.js`), stage], {
        cwd,
        env: env(cwd),
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 60_000,
        killSignal: "SIGKILL",
      });
      let killed = false;
      let errors = "";
      child.stderr.on("data", (chunk) => {
        errors += chunk;
      });
      child.stdout.once("data", (chunk) => {
        if (chunk.toString() === "!") killed = child.kill("SIGKILL");
      });
      await once(child, "close");
      expect(killed, errors).toBe(true);

      const journal = join(storageDir, "sessions", "r14", "changes", "journal.jsonl");
      const log = () => readFile(journal, "utf8");
      const before = await log();
      const boundary = JSON.parse(before.trim().split("\n").at(-1) ?? "").event.type;
      expect(boundary).toBe(
        { prepared: "prepared", committed: "reserved", restore: "applied" }[stage],
      );
      const expected =
        stage === "prepared"
          ? ["original", "original"]
          : stage === "committed"
            ? ["changed", "original"]
            : ["original", "changed"];
      expect(await contents()).toEqual(expected);
      const lines = await open().reconcile();
      const after = await log();
      expect(after.startsWith(before)).toBe(true);
      expect(await open().reconcile()).toEqual(lines);
      expect(await log()).toBe(after);
      expect(await contents()).toEqual(expected);

      if (stage === "prepared") {
        expect(lines).toEqual([expect.stringContaining("未生效 a.txt")]);
      } else if (stage === "committed") {
        expect(lines).toEqual([expect.stringMatching(/a\.txt.*待核对.*\/reconcile/)]);
        const store = open();
        const pending = await store.prepare("write_file", { path: "a.txt", content: "retry" });
        await expect(
          store.commit(pending, { runId: "retry", callId: "retry" }),
        ).rejects.toMatchObject({
          code: "EFFECT_UNKNOWN",
        });
        expect(await contents()).toEqual(expected);
      } else {
        expect(lines).toContainEqual(expect.stringContaining("已恢复 a.txt"));
        expect(lines).toContain("恢复中断，请核对后继续 /undo");
        expect(await open().command("/undo", async () => false)).toContain("未执行恢复");
        expect(await contents()).toEqual(expected);
        const done = await open().command("/undo", async () => true);
        expect(done).toContain("b.txt");
        expect(done).not.toContain("a.txt");
        expect(await contents()).toEqual(["original", "original"]);
        expect(await open().command("/undo", async () => true)).toContain("暂无");
      }
    },
    110_000,
  );
});
