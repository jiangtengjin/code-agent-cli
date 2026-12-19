import { describe, expect, it, vi } from "vitest";
import { checkDeepSeek } from "./deepseek-live.js";

// 真实测试必须主动选择，禁止把 GLM 等厂商的通用密钥发往 DeepSeek。
it.runIf(process.env.RUN_DEEPSEEK_LIVE === "1")(
  "DeepSeek 模型发现、非空回复、用量与多轮对话",
  async () => {
    const result = await checkDeepSeek(process.env.DEEPSEEK_API_KEY);
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(result.checks.map((check) => check.name)).toEqual(["reply", "usage", "history"]);
  },
  165000,
);

describe("DeepSeek 离线验收约束", () => {
  it("专用凭据缺失时零请求，首个上游错误后停止且日志不含密钥", async () => {
    const key = "sk-fake-live-test-123456";
    const request = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ data: [{ id: "deepseek-flash" }] }))
      .mockResolvedValueOnce(new Response(key, { status: 401 }));
    vi.stubGlobal("fetch", request);
    try {
      expect(await checkDeepSeek()).toMatchObject({ ok: false, reason: "MISSING_SECRET" });
      expect(request).not.toHaveBeenCalled();
      const result = await checkDeepSeek(key);
      expect(result).toMatchObject({ ok: false, stage: "reply", reason: "HTTP_401", calls: 1 });
      expect(request).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(result)).not.toContain(key);
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("请求只访问固定端点，单次输出预算 512，日志不含原始内容", async () => {
    const replies = ["hello", "OK", "张三"];
    const request = vi.fn(async (url: string, init: RequestInit) => {
      expect(init.redirect).toBe("error");
      if (url === "https://api.deepseek.com/v1/models")
        return Response.json({ data: [{ id: "deepseek-flash" }] });
      expect(url).toBe("https://api.deepseek.com/v1/chat/completions");
      expect(JSON.parse(String(init.body))).toMatchObject({
        model: "deepseek-flash",
        max_tokens: 512,
      });
      return Response.json({
        choices: [{ message: { content: replies.shift() } }],
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
      });
    });
    vi.stubGlobal("fetch", request);
    try {
      const result = await checkDeepSeek("sk-fake-live-test-123456");
      expect(result).toMatchObject({ ok: true, calls: 3, listed: true });
      expect(result.checks).toHaveLength(3);
      expect(request).toHaveBeenCalledTimes(4);
      expect(JSON.stringify(result)).not.toMatch(/hello|张三|sk-fake/);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
