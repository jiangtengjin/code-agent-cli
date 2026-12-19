import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { revokeTrust, trustWorkspace } from "../../../src/permissions/trust.js";
import { prepareSandbox } from "../../../src/sandbox/process.js";
import { runTerminalTool } from "../../../src/tools/built-in/terminal.js";

describe("runTerminalTool", { timeout: 20_000 }, () => {
  let root: string;
  const windows = it.runIf(process.platform === "win32" && process.arch === "x64");
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "code-agent-受限 "));
    vi.spyOn(process, "cwd").mockReturnValue(root);
    trustWorkspace(root);
  });
  afterEach(() => {
    revokeTrust();
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });
  it("拒绝启动非受管命令", async () => {
    expect(await runTerminalTool.execute({ command: "unknown --version" })).toMatchObject({
      success: false,
      code: "SANDBOX_UNAVAILABLE",
    });
  });
  windows("仅读取允许的副本，不能直接读取原工作区或访问主机环境", async () => {
    const original = join(root, "allowed.txt");
    writeFileSync(original, "input");
    writeFileSync(join(root, ".env"), "secret-marker");
    writeFileSync(
      join(root, "probe.cjs"),
      [
        "const fs=require('node:fs');",
        "if (fs.readFileSync('allowed.txt','utf8')!=='input')process.exit(1);",
        "if (fs.existsSync('.env') || process.env.CODE_AGENT_API_KEY)process.exit(2);",
        `if(fs.existsSync(${JSON.stringify(original)}))process.exit(3);`,
        "fs.writeFileSync('验证哨兵','copy');",
        "console.log('isolated');",
      ].join("\n"),
    );
    const result = await runTerminalTool.execute({ command: "node probe.cjs" });
    expect(existsSync(join(root, "验证哨兵"))).toBe(false);
    expect(result, JSON.stringify(result)).toMatchObject({
      success: true,
      data: { stdout: "isolated" },
    });
  });

  windows("不能连接到宿主回环监听器", async () => {
    let requests = 0;
    const server = createServer((socket) => {
      requests++;
      socket.end();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const port = (server.address() as { port: number }).port;
      writeFileSync(
        join(root, "network.cjs"),
        [
          `const client=require('node:net').connect(${port},'127.0.0.1');`,
          "client.on('connect',()=>process.exit(8));",
          "client.on('error',e=>console.log(e.code));",
        ].join("\n"),
      );
      const result = await runTerminalTool.execute({ command: "node network.cjs" });
      expect(result, JSON.stringify(result)).toMatchObject({
        success: true,
        data: { stdout: expect.stringMatching(/EACCES|EPERM/) },
      });
      expect(requests).toBe(0);
    } finally {
      server.close();
    }
  });
  windows("关闭受管启动器同时终止已就绪的子进程", async () => {
    writeFileSync(join(root, "child.cjs"), "console.log(process.pid);setInterval(()=>{},5000)");
    writeFileSync(
      join(root, "parent.cjs"),
      "require('node:child_process').spawn(process.execPath,['--preserve-symlinks-main','child.cjs'],{stdio:'inherit'})",
    );
    const plan = prepareSandbox("node parent.cjs");
    const proc = spawn(plan.command, plan.args, {
      cwd: plan.cwd,
      env: plan.env,
      windowsHide: true,
    });
    const closed = once(proc, "close");
    try {
      const ready = await Promise.race([
        once(proc.stdout, "data"),
        once(proc.stderr, "data"),
        closed,
      ]);
      expect(String(ready[0])).toMatch(/^[1-9][0-9]*\s*$/);
      const pid = Number(ready[0]);
      expect(process.kill(pid, 0)).toBe(true);
      proc.kill();
      await closed;
      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow());
    } finally {
      proc.kill();
      await closed;
      plan.cleanup();
    }
  });
  windows("executes a safe command and returns stdout", async () => {
    const result = await runTerminalTool.execute({
      command: "node -e \"process.stdout.write('terminal-ok')\"",
    });

    expect(result, JSON.stringify(result)).toMatchObject({
      success: true,
      data: {
        stdout: "terminal-ok",
        exitCode: 0,
      },
    });
  });

  it("blocks dangerous commands before execution", async () => {
    const result = await runTerminalTool.execute({
      command: "rm -rf /",
    });

    expect(result).toEqual({
      success: false,
      error: "危险命令已被拦截",
    });
  });

  windows("fails when the command times out", async () => {
    const result = await runTerminalTool.execute({
      command: 'node -e "setTimeout(() => {}, 200)"',
      timeoutMs: 50,
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain("超时");
  });
});
