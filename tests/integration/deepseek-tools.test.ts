import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkDeepSeekTools } from "./deepseek-tools-live.js";

const key = "sk-fake-tools-test-123456";
const request = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();

function readCall(path = "probe.txt", id = "remote-call-1") {
  return {
    id,
    type: "function",
    function: { name: "read_file", arguments: JSON.stringify({ path }) },
  };
}

function reply(content: string | null, tool_calls?: ReturnType<typeof readCall>[]) {
  return Response.json({
    choices: [
      {
        finish_reason: tool_calls ? "tool_calls" : "stop",
        message: { role: "assistant", content, tool_calls },
      },
    ],
    usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 },
  });
}

describe("DeepSeek 工具调用离线验收约束", () => {
  beforeEach(() => {
    request.mockReset();
    vi.stubGlobal("fetch", request);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("两轮请求只提供 read_file，回传原始调用 ID 和工具实际读到的随机值", async () => {
    let value = "";
    request
      .mockResolvedValueOnce(reply(null, [readCall()]))
      .mockImplementationOnce(async (_, init) => {
        const tool = JSON.parse(String(init.body)).messages.at(-1);
        value = JSON.parse(tool.content).data.content;
        return reply(value);
      });
    const result = await checkDeepSeekTools(key);
    expect(request).toHaveBeenCalledTimes(2);
    const [first, second] = request.mock.calls.map(([url, init]) => {
      expect(url).toBe("https://api.deepseek.com/v1/chat/completions");
      expect(init).toMatchObject({ method: "POST", redirect: "error" });
      expect(new Headers(init.headers).get("Authorization")).toBe(`Bearer ${key}`);
      const body = JSON.parse(String(init.body));
      expect(body).toMatchObject({
        model: "deepseek-flash",
        thinking: { type: "disabled" },
        max_tokens: 512,
        tools: [{ type: "function", function: { name: "read_file" } }],
      });
      return body;
    });
    expect(value).toBeTruthy();
    expect(JSON.stringify(first)).not.toContain(value);
    expect(second.messages).toMatchObject([
      ...first.messages,
      { role: "assistant", tool_calls: [readCall()] },
      { role: "tool", tool_call_id: readCall().id },
    ]);
    expect(JSON.parse(second.messages.at(-1).content)).toMatchObject({
      success: true,
      data: { content: value },
    });
    expect(result).toMatchObject({
      ok: true,
      calls: 2,
      usage: { promptTokens: 40, completionTokens: 10, totalTokens: 50, calls: 2 },
    });
    const report = JSON.stringify(result);
    expect(report).not.toContain(value);
    expect(report).not.toContain(key);
    expect(report).not.toContain(readCall().id);
  });

  it("缺少专用密钥时不请求模型", async () => {
    expect(await checkDeepSeekTools()).toMatchObject({ ok: false, calls: 0 });
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    { name: "目录穿越", calls: [readCall("../probe.txt")] },
    { name: "多次调用", calls: [readCall(), readCall("probe.txt", "remote-call-2")] },
  ])("$name 时在第二轮请求前停止", async ({ calls }) => {
    request.mockResolvedValueOnce(reply(null, calls));
    expect(await checkDeepSeekTools(key)).toMatchObject({ ok: false, calls: 1 });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("拒绝与文件内容不符的回答，报告中不包含原文", async () => {
    request
      .mockResolvedValueOnce(reply(null, [readCall()]))
      .mockResolvedValueOnce(reply("wrong-answer"));
    const result = await checkDeepSeekTools(key);
    expect(result).toMatchObject({ ok: false, calls: 2 });
    expect(request).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(result)).not.toContain("wrong-answer");
  });

  it("上游报错后不重试，不输出密钥或错误正文", async () => {
    request.mockResolvedValueOnce(new Response(`provider-body ${key}`, { status: 429 }));
    const result = await checkDeepSeekTools(key);
    expect(result).toMatchObject({ ok: false, calls: 1 });
    expect(request).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(result)).not.toMatch(/provider-body|sk-fake/);
  });
});
