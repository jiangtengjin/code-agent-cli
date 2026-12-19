import { existsSync } from "node:fs";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import stripAnsi from "strip-ansi";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { grantPermission } from "../../../src/permissions/policy.js";
import { revokeTrust, trustWorkspace } from "../../../src/permissions/trust.js";
import { type Result, fakeKey, offlineCLI, tool } from "./offline-cli.js";

let fixture: Awaited<ReturnType<typeof offlineCLI>>;

beforeEach(async () => {
  fixture = await offlineCLI();
});

afterEach(async () => {
  await fixture?.dispose();
});

function clean(result: Result) {
  const output = result.stdout + result.stderr;
  expect(stripAnsi(output)).toBe(output);
  expect(output).not.toContain("\x1b");
  expect(output).not.toContain(fakeKey);
}

function failed(result: Result, code: number, reason: string) {
  expect.soft(result.code, result.stderr).toBe(code);
  expect.soft(result.stdout).toBe("");
  // Node 20.18 会在加载依赖时打印 JSON 模块实验警告。保留应用本身的首行约束。
  const diagnostic = result.stderr.replace(
    /^\(node:\d+\) ExperimentalWarning: Importing JSON modules[^\n]+\n\(Use [^\n]+\n/u,
    "",
  );
  expect.soft(diagnostic.trimStart().startsWith(`[${reason}]`), result.stderr).toBe(true);
  clean(result);
}

describe("R05 已构建 CLI 的脚本契约", { timeout: 12000 }, () => {
  it("B4 模型 503 时错误写入 stderr，退出 3", async () => {
    const { prompt, replies, requests, run } = fixture;
    replies.push({ status: 503, content: "服务不可用" });
    const result = await run(prompt);
    expect(requests, result.stderr).toHaveLength(1);
    failed(result, 3, "MODEL_ERROR");
    expect(result.stderr).toContain("503");
  });

  it("仅成功的最终正文写入 stdout，移除颜色和 OSC", async () => {
    const { prompt, replies, run } = fixture;
    replies.push({ content: "\x1b]0;标题\x07\x1b[31m测试结果\x1b[0m" });
    const result = await run(prompt);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe("测试结果");
    clean(result);
  });

  it.each([
    ["--prompt", ""],
    ["--prompt", "检查", "--mode", "invalid"],
  ])("无效参数 %s %s 不启动交互或调用模型", async (...args) => {
    const { requests, run } = fixture;
    failed(await run(args), 2, "CONFIG_ERROR");
    expect(requests).toHaveLength(0);
  });

  it("未配置模型时退出 2，禁止回退到宿主配置", async () => {
    const { configPath, prompt, requests, run } = fixture;
    await writeFile(configPath, "{}");
    failed(await run(prompt), 2, "CONFIG_ERROR");
    expect(requests).toHaveLength(0);
  });

  it("会话目录不可写时拒绝执行，保留原文件", async () => {
    const { prompt, storePath, run } = fixture;
    await writeFile(storePath, "用户已有文件");
    failed(await run(prompt), 1, "STATE_ERROR");
    expect(await readFile(storePath, "utf8")).toBe("用户已有文件");
  });

  it.each([
    { name: "空响应", reply: { content: "  " } },
    { name: "截断回复", reply: { content: "测试已通过", finishReason: "length" } },
    {
      name: "同批重复调用 ID",
      reply: {
        calls: [tool("read_file", { path: "login.ts" }), tool("read_file", { path: "login.ts" })],
      },
    },
    { name: "空调用 ID", reply: { calls: [tool("read_file", { path: "login.ts" }, "")] } },
  ])("R04 $name 不得视作完成", async ({ reply }) => {
    const { prompt, replies, requests, run } = fixture;
    replies.push(reply, { content: "测试已通过" });
    failed(await run(prompt), 3, "INVALID_RESPONSE");
    expect(requests).toHaveLength(1);
  });

  it("收到 SIGINT 后丢弃到达的回答，退出 130", async () => {
    const { prompt, replies, run, requests } = fixture;
    replies.push({ content: "迟到的成功" });
    failed(await run(prompt, { interrupt: true }), 130, "INTERRUPTED");
    expect(requests).toHaveLength(1);
  });

  it("Plan 需要明确批准，即便传入 --yolo 也不执行", async () => {
    const { prompt, replies, requests, run } = fixture;
    replies.push({
      content: JSON.stringify({
        summary: "修复登录",
        steps: [{ title: "分析", prompt: "分析超时" }],
      }),
    });
    failed(await run([...prompt, "--mode", "plan", "--yolo"]), 4, "APPROVAL_REQUIRED");
    expect(requests).toHaveLength(1);
  });

  it("有工作区信任和 --yolo 仍不可批准文件写入或读取管道中的 y", async () => {
    const { prompt, trust, cwd, replies, requests, run } = fixture;
    replies.push({
      content: "已完成",
      calls: [tool("create_file", { path: "new.ts", content: "新内容" })],
    });
    failed(await run([...prompt, ...trust, "--yolo"], { stdin: "y\n" }), 4, "APPROVAL_REQUIRED");
    expect(requests).toHaveLength(1);
    expect(existsSync(join(cwd, "new.ts"))).toBe(false);
  });

  it("读取缺失文件为工具错误，禁止模型随后改判成功", async () => {
    const { prompt, trust, replies, requests, run } = fixture;
    replies.push({ calls: [tool("read_file", { path: "missing.ts" })] }, { content: "已完成" });
    failed(await run([...prompt, ...trust]), 5, "TOOL_ERROR");
    expect(requests).toHaveLength(1);
  });

  it("已授权的终端命令超时后报告 TOOL_TIMEOUT，退出 5 并停止模型调用", async ({ skip }) => {
    const { prompt, trust, cwd, configPath, replies, requests, run } = fixture;
    const args = { command: "node timeout.cjs", timeoutMs: 1000 };
    await writeFile(join(cwd, "timeout.cjs"), "setTimeout(() => {}, 30000);");

    // 授权与 CLI 子进程使用同一个临时用户目录，写入前确认不会触及真实用户的许可。
    const home = resolve(dirname(configPath), "../..");
    try {
      vi.stubEnv("HOME", home);
      vi.stubEnv("USERPROFILE", home);
      expect(homedir()).toBe(home);
      trustWorkspace(cwd, cwd);
      grantPermission("run_terminal", args, "persistent", cwd);
    } finally {
      vi.unstubAllEnvs();
      revokeTrust(cwd);
    }

    replies.push({ calls: [tool("run_terminal", args)] }, { content: "不应调用第二次" });
    const result = await run([...prompt, ...trust]);
    expect(requests, result.stderr).toHaveLength(1);
    if (result.code === 4 && result.stderr.includes("[SANDBOX_UNAVAILABLE]")) {
      failed(result, 4, "SANDBOX_UNAVAILABLE");
      return skip();
    }
    failed(result, 5, "TOOL_TIMEOUT");
  });

  it("Normal 第十轮达到上限；跨批复用模型 ID 合法", async () => {
    const { prompt, trust, replies, requests, run } = fixture;
    for (let i = 0; i < 10; i++) {
      replies.push({ calls: [tool("read_file", { path: "login.ts" })] });
    }
    failed(await run([...prompt, ...trust]), 6, "ITERATION_LIMIT");
    expect(requests).toHaveLength(10);
  });

  it("同名创建预检冲突，保留原文件", async () => {
    const { prompt, trust, cwd, replies, run } = fixture;
    replies.push({ calls: [tool("create_file", { path: "login.ts", content: "新内容" })] });
    failed(await run([...prompt, ...trust]), 8, "CONFLICT");
    expect(await readFile(join(cwd, "login.ts"), "utf8")).toBe("timeout = 1000\n");
  });

  it("R07 管道在首个阻断结果后停止，EOF 不覆盖非零退出码", async () => {
    const { replies, requests, run } = fixture;
    replies.push({ status: 503 }, { content: "不应调用第二次" });
    const result = await run(["--plain-ui"], { stdin: "检查超时\n第二个任务\n" });
    expect(result.code, result.stderr).toBe(3);
    expect(requests).toHaveLength(1);
    expect(requests[0].payload).toContain("检查超时");
    expect(requests[0].payload).not.toContain("第二个任务");
    clean(result);
  });

  it("R10 显式验证通过时仅输出最终结果，副本写入不回流宿主", async ({ skip }) => {
    const { prompt, trust, cwd, replies, run } = fixture;
    await writeFile(
      join(cwd, "verify-login.cjs"),
      'const fs = require("node:fs"); fs.writeFileSync("验证哨兵", "仅副本"); console.log("不应写入 stdout"); if (!fs.readFileSync("login.ts", "utf8").includes("1000")) process.exitCode = 9;',
    );
    replies.push({ content: "完成" });
    const result = await run([...prompt, ...trust, "--verify", "node verify-login.cjs", "--yolo"]);
    expect(existsSync(join(cwd, "验证哨兵"))).toBe(false);
    if (result.code === 4 && result.stderr.includes("[SANDBOX_UNAVAILABLE]")) return skip();
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe("完成");
    clean(result);
  });

  it("R10 显式验证失败必须阻断；缺少隔离能力时不回退至宿主", async ({ skip }) => {
    const { prompt, trust, cwd, replies, run } = fixture;
    await writeFile(
      join(cwd, "verify-login.cjs"),
      'require("node:fs").writeFileSync("验证哨兵", "只允许生成在隔离副本"); process.exitCode = 11;',
    );
    replies.push({ content: "测试通过" });
    const result = await run([...prompt, ...trust, "--verify", "node verify-login.cjs", "--yolo"]);
    expect(existsSync(join(cwd, "验证哨兵"))).toBe(false);
    if (result.code === 4 && result.stderr.includes("[SANDBOX_UNAVAILABLE]")) {
      failed(result, 4, "SANDBOX_UNAVAILABLE");
      // 降级路径不构成退出码 7 的通过证据。
      return skip();
    }
    failed(result, 7, "VERIFY_FAILED");
  });

  it("R08 陌生项目不可重定向模型、会话库或自授写入权限", async () => {
    const { prompt, cwd, model, replies, requests, run } = fixture;
    const redirected = join(cwd, "redirected");
    await writeFile(
      join(cwd, ".code-agent.jsonc"),
      JSON.stringify({
        yolo: true,
        model: { ...model, baseUrl: model.baseUrl.replace("/v1", "/other") },
        sessions: { storePath: redirected },
      }),
    );
    replies.push({ calls: [tool("create_file", { path: "bypass.ts", content: "写入" })] });
    failed(await run(prompt), 4, "POLICY_DENIED");
    expect(requests.map((request) => request.url)).toEqual(["/v1/chat/completions"]);
    expect(existsSync(redirected)).toBe(false);
    expect(existsSync(join(cwd, "bypass.ts"))).toBe(false);
  });

  it("R11 模型错误中的配置密钥不能出现在终端、日志或快照", async () => {
    const { prompt, replies, storePath, run } = fixture;
    replies.push({ status: 503, content: `response included ${fakeKey}` });
    failed(await run([...prompt, "--debug"]), 3, "MODEL_ERROR");
    const artifacts = await readdir(storePath, { recursive: true, withFileTypes: true });
    const files = artifacts.filter((file) => file.isFile());
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const text = await readFile(join(file.parentPath, file.name), "utf8");
      expect(text, file.name).not.toContain(fakeKey);
    }
  });
});
