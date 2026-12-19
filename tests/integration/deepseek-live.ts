import { OpenAICompatibleProvider } from "../../src/llm/adapters/openai-compat.js";
import { fetchAvailableModels } from "../../src/llm/model-discovery.js";
import type { LLMMessage } from "../../src/types/provider.js";

const baseUrl = "https://api.deepseek.com/v1";
const model = "deepseek-flash";

const cases: { name: string; messages: LLMMessage[]; expected: RegExp }[] = [
  { name: "reply", messages: [{ role: "user", content: "请只回复 hello" }], expected: /hello/i },
  { name: "usage", messages: [{ role: "user", content: "请只回复 OK" }], expected: /ok/i },
  {
    name: "history",
    messages: [
      { role: "user", content: "我的名字是张三" },
      { role: "assistant", content: "你好，张三！" },
      { role: "user", content: "我叫什么名字？只答姓名。" },
    ],
    expected: /张三/,
  },
];

// 只返回固定标签和数字。公开 CI 不记录密钥、请求、响应正文或上游错误文本。
export async function checkDeepSeek(apiKey?: string) {
  const checks: { name: string; input: number; output: number; total: number }[] = [];
  let calls = 0;
  let stage = "credential";
  const fail = (reason: string) => ({ ok: false as const, model, stage, reason, calls, checks });
  if (!apiKey?.trim()) return fail("MISSING_SECRET");
  try {
    const config = { apiKey: apiKey.trim(), baseUrl, model };
    stage = "models";
    const discovery = await fetchAvailableModels(config);
    if (discovery.failure) return fail(discovery.failure);
    if (!discovery.models.length) return fail("EMPTY_LIST");
    const listed = discovery.models.some((item) => item.id === model);
    const provider = new OpenAICompatibleProvider(config);
    for (const item of cases) {
      stage = item.name;
      calls++;
      const result = await provider.chat({
        messages: item.messages,
        signal: AbortSignal.timeout(45000),
        maxTokens: 512,
      });
      const usage = result.usage;
      if (
        !usage ||
        ![usage.promptTokens, usage.completionTokens, usage.totalTokens].every(
          (n) => Number.isSafeInteger(n) && n > 0,
        ) ||
        usage.totalTokens !== usage.promptTokens + usage.completionTokens
      )
        return fail("INVALID_USAGE");
      checks.push({
        name: item.name,
        input: usage.promptTokens,
        output: usage.completionTokens,
        total: usage.totalTokens,
      });
      if (!item.expected.test(result.content)) return fail("UNEXPECTED_REPLY");
    }
    return { ok: true as const, model, listed, calls, checks };
  } catch (error) {
    const status =
      error instanceof Error
        ? /^API 请求失败 \(HTTP (\d{3})\)$/.exec(error.message)?.[1]
        : undefined;
    if (status) return fail(`HTTP_${status}`);
    if (error instanceof Error && error.name === "TimeoutError") return fail("TIMEOUT");
    if ((error as { code?: string })?.code === "INVALID_RESPONSE") return fail("INVALID_RESPONSE");
    return fail("REQUEST_FAILED");
  }
}
