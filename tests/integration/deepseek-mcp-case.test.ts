import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LLMProvider } from "../../src/llm/provider.js";
import { revokeTrust, trustWorkspace } from "../../src/permissions/trust.js";
import { checkMcp } from "./deepseek-mcp-case.js";

describe.runIf(process.platform === "win32")("DeepSeek 离线预检 · 真实 stdio MCP", () => {
  let home: string;
  let cwd: string;

  beforeEach(() => {
    home = realpathSync.native(mkdtempSync(join(tmpdir(), "deepseek-mcp-")));
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    cwd = join(home, "repo");
    mkdirSync(cwd);
    trustWorkspace(cwd, cwd);
  });

  afterEach(() => {
    try {
      revokeTrust(cwd);
    } finally {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  const call = { id: "remote-1", name: "mcp_demo_probe", args: {} };
  const model = "offline";

  it("通过真实沙箱和 MCP 握手返回随机值，消息按原始 ID 配对", async () => {
    let value = "";
    const chat = vi
      .fn<LLMProvider["chat"]>()
      .mockResolvedValueOnce({ model, content: "", toolCalls: [call] })
      .mockImplementationOnce(async ({ messages }) => {
        expect(messages[2]).toMatchObject({ role: "tool", toolCallId: call.id });
        value = JSON.parse(String(messages[2].content)).data;
        return { model, content: value };
      });
    await checkMcp(cwd, { name: model, chat });
    expect(chat).toHaveBeenCalledTimes(2);
    expect(value).toMatch(/^[a-f0-9]{12}$/);
    expect(JSON.stringify(chat.mock.calls[0])).not.toContain(value);
    expect(existsSync(join(cwd, "server.cjs"))).toBe(false);
  }, 60000);

  it("拒绝带参数的调用，停止后续请求并清理服务", async () => {
    const chat = vi.fn<LLMProvider["chat"]>().mockResolvedValueOnce({
      model,
      content: "",
      toolCalls: [{ ...call, args: { path: "other.txt" } }],
    });
    await expect(checkMcp(cwd, { name: model, chat })).rejects.toThrow("MCP_CALL");
    expect(chat).toHaveBeenCalledTimes(1);
    expect(existsSync(join(cwd, "server.cjs"))).toBe(false);
  }, 60000);
});
