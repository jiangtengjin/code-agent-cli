import { spawn } from "node:child_process";
import { prepareSandbox } from "../../sandbox/process.js";
import type { ToolDefinition } from "../../types/tool.js";
import { redactText } from "../../utils/redact.js";
import { isDangerousCommand } from "../../utils/security.js";
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_BUFFER_BYTES = 4 * 1024 * 1024;

interface RunTerminalArgs {
  command: string;
  cwd?: string;
  timeoutMs?: number;
}

export const runTerminalTool: ToolDefinition = {
  name: "run_terminal",
  description: "在 Windows 隔离副本内执行 node 命令，临时写入不回流，返回 stdout/stderr 和退出状态",
  parameters: {
    type: "object",
    properties: {
      command: { type: "string", description: "要执行的终端命令" },
      cwd: { type: "string", description: "命令工作目录，默认当前目录" },
      timeoutMs: { type: "number", description: "命令超时时间（毫秒），默认 30000" },
    },
    required: ["command"],
  },
  requiresConfirm: true,
  async execute(args, context) {
    const { command, cwd, timeoutMs = DEFAULT_TIMEOUT_MS } = args as unknown as RunTerminalArgs;

    if (!command?.trim()) {
      return {
        success: false,
        error: "命令不能为空",
      };
    }

    if (isDangerousCommand(command)) {
      return {
        success: false,
        error: "危险命令已被拦截",
      };
    }

    const signal = context?.signal;
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 600_000)
      return { success: false, error: "超时参数无效" };
    let prepared: ReturnType<typeof prepareSandbox> | undefined;
    try {
      prepared = prepareSandbox(command, cwd, signal, context?.cwd);
      signal?.throwIfAborted();
      const proc = spawn(prepared.command, prepared.args, {
        cwd: prepared.cwd,
        env: prepared.env,
        windowsHide: true,
        stdio: "pipe",
      });
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let overflow = false;
      let size = 0;
      let timedOut = false;
      const cancel = () => {
        proc.kill();
      };
      function collect(target: Buffer[], chunk: Buffer) {
        size += chunk.length;
        if (size > MAX_BUFFER_BYTES) {
          overflow = true;
          cancel();
        } else target.push(chunk);
      }
      proc.stdout.on("data", (chunk) => collect(stdout, chunk));
      proc.stderr.on("data", (chunk) => collect(stderr, chunk));
      const timer = setTimeout(() => {
        timedOut = true;
        cancel();
      }, timeoutMs);
      signal?.addEventListener("abort", cancel, { once: true });
      proc.stdin.end();
      const exitCode = await new Promise<number | null>((resolve, reject) => {
        proc.once("error", reject);
        proc.once("close", resolve);
      }).finally(() => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
      });
      signal?.throwIfAborted();
      if (timedOut) return { success: false, code: "TOOL_TIMEOUT", error: "命令执行超时" };
      if (overflow) return { success: false, code: "TOOL_ERROR", error: "命令输出超过限制" };
      const data = {
        exitCode,
        inputDigest: prepared.digest,
        stdout: redactText(Buffer.concat(stdout).toString()).trimEnd(),
        stderr: redactText(Buffer.concat(stderr).toString()).trimEnd(),
      };
      if (exitCode === 253 && data.stderr.includes("SANDBOX_UNAVAILABLE"))
        return { success: false, code: "SANDBOX_UNAVAILABLE", error: data.stderr };
      if (!prepared.unchanged())
        return {
          success: false,
          code: "CONFLICT",
          error: "执行期间输入版本变化，验证已失效",
          data,
        };
      return exitCode === 0
        ? { success: true, data }
        : { success: false, code: "TOOL_ERROR", error: `命令执行失败，退出码 ${exitCode}`, data };
    } catch (error) {
      signal?.throwIfAborted();
      return {
        success: false,
        code:
          (error as { code?: string }).code === "POLICY_DENIED"
            ? "POLICY_DENIED"
            : "SANDBOX_UNAVAILABLE",
        error: redactText(String(error)),
      };
    } finally {
      prepared?.cleanup();
    }
  },
};
