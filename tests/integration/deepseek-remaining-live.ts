import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { OpenAICompatibleProvider } from "../../src/llm/adapters/openai-compat.js";
import type { LLMProvider } from "../../src/llm/provider.js";
import { revokeTrust, trustWorkspace } from "../../src/permissions/trust.js";
import { UsageTracker } from "../../src/session/usage.js";
import { checkPlan, checkTerminal, checkWrite } from "./deepseek-actions-case.js";
import { checkChild } from "./deepseek-child-case.js";
import { checkMcp } from "./deepseek-mcp-case.js";

const model = "deepseek-flash";
type Scenario = (cwd: string, provider: LLMProvider) => Promise<void>;
const cases: [string, number, Scenario][] = [
  ["reject", 1, (cwd, p) => checkWrite(cwd, p, "reject")],
  ["cancel", 1, (cwd, p) => checkWrite(cwd, p, "cancel")],
  ["write_undo", 2, (cwd, p) => checkWrite(cwd, p, "approve")],
  ["terminal", 2, checkTerminal],
  ["mcp", 2, checkMcp],
  ["child", 4, checkChild],
  ["plan", 3, checkPlan],
];

// 只在独立 Windows 进程调用。临时用户目录避免加载项目以外的规则和许可。
export async function checkRemaining(apiKey?: string) {
  if (!apiKey?.trim()) return { ok: false, reason: "MISSING_SECRET", calls: 0 };
  if (process.platform !== "win32") return { ok: false, reason: "WINDOWS_REQUIRED", calls: 0 };
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "phase4-live-")));
  const before = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  const checks = [];
  const total = new UsageTracker();
  let requests = 0;
  let fatal = false;
  try {
    process.env.USERPROFILE = process.env.HOME = base;
    if (realpathSync.native(homedir()) !== base) throw Error("HOME");
    const client = new OpenAICompatibleProvider({
      apiKey: apiKey.trim(),
      model,
      baseUrl: "https://api.deepseek.com/v1",
    });
    for (const [name, limit, run] of cases) {
      if (fatal) break;
      const cwd = join(base, name);
      mkdirSync(cwd);
      trustWorkspace(cwd, cwd);
      let calls = 0;
      const usage = new UsageTracker();
      let status = "CHECK_FAILED";
      try {
        await run(cwd, {
          name: client.name,
          async chat(params) {
            if (fatal || calls >= limit || requests >= 15) throw Error("LIMIT");
            const timeout = AbortSignal.timeout(45000);
            const signal = params.signal ? AbortSignal.any([timeout, params.signal]) : timeout;
            signal.throwIfAborted();
            calls++;
            requests++;
            try {
              const response = await client.chat({
                ...params,
                signal,
                maxTokens: 512,
                tools: params.tools?.length ? params.tools : undefined,
              });
              const u = response.usage;
              if (
                !u ||
                ![u.promptTokens, u.completionTokens, u.totalTokens].every(
                  (n) => Number.isSafeInteger(n) && n > 0,
                ) ||
                u.totalTokens !== u.promptTokens + u.completionTokens ||
                u.completionTokens > 512
              )
                throw Error("USAGE");
              usage.record(u);
              total.record(u);
              return response;
            } catch (error) {
              const http =
                error instanceof Error
                  ? /^API 请求失败 \(HTTP (\d{3})\)$/.exec(error.message)?.[1]
                  : undefined;
              status = http ? `HTTP_${http}` : "REQUEST_FAILED";
              fatal = true;
              throw Error(status);
            }
          },
        });
        if (calls === limit && usage.snapshot().calls === limit) status = "PASS";
      } catch (error) {
        // 只报告测试程序自身的固定阶段，屏蔽模型、工具和上游错误原文。
        if (
          !fatal &&
          error instanceof Error &&
          [
            "APPROVAL",
            "COMMIT",
            "RECOVERY",
            "UNDO",
            "STOP",
            "TERMINAL",
            "MCP_START",
            "MCP_CALL",
            "MCP_RESULT",
            "MCP_ANSWER",
            "MCP_CLEANUP",
            "CHILD_CHECK_FAILED",
            "PLAN",
            "STEPS",
          ].includes(error.message)
        )
          status = error.message;
      } finally {
        revokeTrust(cwd);
      }
      checks.push({ name, status, calls, usage: usage.snapshot() });
    }
  } finally {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(base, { recursive: true, force: true, maxRetries: 3 });
  }
  return {
    ok: checks.length === cases.length && checks.every((c) => c.status === "PASS"),
    model,
    calls: requests,
    checks,
    usage: total.snapshot(),
  };
}
