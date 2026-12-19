import type { LLMConfig } from "../types/config.js";
import { registerSecret } from "../utils/redact.js";

export const DEFAULT_BASE_URLS: Record<string, string> = {
  deepseek: "https://api.deepseek.com/v1",
  qwen: "https://dashscope.aliyuncs.com/compatible-mode/v1",
  glm: "https://open.bigmodel.cn/api/coding/paas/v4",
  ollama: "http://localhost:11434/v1",
  kimi: "https://api.moonshot.cn/v1",
  doubao: "https://ark.cn-beijing.volces.com/api/v3",
  spark: "https://maas-coding-api.cn-huabei-1.xf-yun.com/v1",
};

export function canonicalEndpoint(value: string, provider?: string): string {
  const url = new URL(value);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    (url.protocol !== "https:" && !(url.protocol === "http:" && local)) ||
    (provider === "ollama" && !local) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    /[\\?#]|\p{Cc}/u.test(value)
  )
    throw new Error("模型地址不受支持，请使用 HTTPS 或指定回环地址");
  return url.href.replace(/\/+$/, "");
}

export function modelEndpoint(model: Partial<LLMConfig>): string {
  return canonicalEndpoint(
    model.baseUrl ?? DEFAULT_BASE_URLS[model.provider ?? ""] ?? "",
    model.provider,
  );
}

export function sameTarget(a: Partial<LLMConfig>, b: Partial<LLMConfig>): boolean {
  if (a.provider !== b.provider) return false;
  try {
    return modelEndpoint(a) === modelEndpoint(b);
  } catch {
    return false;
  }
}

export function isCredentialRef(value: string): boolean {
  return /^\$\{(?:CODE_AGENT(?:_[A-Z0-9]+)*|DEEPSEEK|GLM|DASHSCOPE|OPENAI|ANTHROPIC|MOONSHOT|QWEN)_(?:API_KEY|TOKEN|SECRET)\}$/.test(
    value,
  );
}

export function resolveCredential(value?: string): string | undefined {
  if (!value) return;
  if (value.startsWith("$" + "{") && !isCredentialRef(value))
    throw new Error("不允许引用该环境变量");
  const secret = isCredentialRef(value) ? process.env[value.slice(2, -1)] : value;
  registerSecret(secret);
  return secret;
}
