import { afterEach, describe, expect, it, vi } from "vitest";
import { checkRemaining } from "./deepseek-remaining-live.js";

const fake = "sk-fake-remaining-123456";
function reply(content: string, name?: string, args?: object) {
  const tool_calls = name
    ? [{ type: "function", id: "upstream-id", function: { name, arguments: JSON.stringify(args) } }]
    : undefined;
  return Response.json({
    choices: [{ finish_reason: name ? "tool_calls" : "stop", message: { content, tool_calls } }],
    usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 },
  });
}

describe.runIf(process.platform === "win32")("DeepSeek 剩余场景离线预检", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("无凭据不请求，认证失败立即停止且不泄露响应", async () => {
    const request = vi.fn().mockResolvedValueOnce(new Response(fake, { status: 401 }));
    vi.stubGlobal("fetch", request);
    expect(await checkRemaining()).toMatchObject({ ok: false, calls: 0 });
    expect(request).not.toHaveBeenCalled();
    const result = await checkRemaining(fake);
    expect(result).toMatchObject({ ok: false, calls: 1, checks: [{ status: "HTTP_401" }] });
    expect(JSON.stringify(result)).not.toContain(fake);
    expect(request).toHaveBeenCalledTimes(1);
  });
  it("拒绝与取消不执行，验收真实写入、恢复、受限终端、MCP、父子执行和计划", async () => {
    const request = vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toBe("https://api.deepseek.com/v1/chat/completions");
      expect(init.redirect).toBe("error");
      const body = JSON.parse(String(init.body));
      expect(body.model).toBe("deepseek-flash");
      expect(body.max_tokens).toBe(512);
      const last = body.messages.at(-1);
      if (last.role === "tool") {
        const data = JSON.parse(last.content).data;
        return reply(
          typeof data === "string"
            ? data
            : (data.content ?? data.result ?? data.status ?? data.stdout),
        );
      }
      if (body.tools?.length === 2)
        return reply("", "spawn_agent", { agent_type: "reader", task: "read child.txt" });
      switch (body.tools?.[0].function.name) {
        case "write_file":
          return reply("", "write_file", { path: "state.txt", content: "READY" });
        case "run_terminal":
          return reply("", "run_terminal", { command: "node verify.cjs" });
        case "mcp_demo_probe":
          return reply("", "mcp_demo_probe", {});
        case "read_file":
          return reply("", "read_file", { path: "child.txt" });
        default:
          if (last.content === "只回复 ALPHA") return reply("ALPHA");
          if (last.content === "只回复 BETA") return reply("BETA");
          return reply(
            JSON.stringify({
              summary: "test",
              steps: [
                { title: "A", prompt: "只回复 ALPHA" },
                { title: "B", prompt: "只回复 BETA" },
              ],
            }),
          );
      }
    });
    vi.stubGlobal("fetch", request);
    const result = await checkRemaining(fake);
    expect(result, JSON.stringify(result)).toMatchObject({
      ok: true,
      calls: 15,
      usage: { calls: 15, totalTokens: 195 },
    });
    expect(request).toHaveBeenCalledTimes(15);
    expect(JSON.stringify(result)).not.toMatch(/sk-fake|upstream-id|READY|ALPHA|child.txt/);
  }, 90000);
});
