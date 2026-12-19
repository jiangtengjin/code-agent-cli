import type { LLMResponse } from "../../types/provider.js";
import { redact, registerSecret } from "../../utils/redact.js";
import { canonicalEndpoint } from "../endpoint.js";
import type { ChatParams, LLMProvider } from "../provider.js";

interface OpenAICompatConfig {
  model: string;
  baseUrl: string;
  apiKey: string;
}

export class OpenAICompatibleProvider implements LLMProvider {
  readonly name = "openai-compatible";

  private readonly config: OpenAICompatConfig;
  constructor(config: OpenAICompatConfig) {
    this.config = { ...config, baseUrl: canonicalEndpoint(config.baseUrl) };
    registerSecret(config.apiKey);
  }

  async chat(params: ChatParams): Promise<LLMResponse> {
    const response = await fetch(`${this.config.baseUrl}/chat/completions`, {
      method: "POST",
      redirect: "error",
      headers: {
        "Content-Type": "application/json",
        ...(this.config.apiKey ? { Authorization: `Bearer ${this.config.apiKey}` } : {}),
      },
      signal: params.signal,
      body: JSON.stringify({
        model: this.config.model,
        // 会话不保存推理内容。DeepSeek 思考模式下的工具续轮要求完整回传该字段。
        thinking:
          params.tools?.length &&
          this.config.model === "deepseek-flash" &&
          new URL(this.config.baseUrl).origin === "https://api.deepseek.com"
            ? { type: "disabled" }
            : undefined,
        messages: [
          ...(params.systemPrompt
            ? [{ role: "system" as const, content: redact(params.systemPrompt) }]
            : []),
          ...redact(params.messages).map((m) => {
            const msg: Record<string, unknown> = {
              role: m.role,
              content: m.content,
            };
            // tool 消息需要 tool_call_id
            if (m.role === "tool" && m.toolCallId) {
              msg.tool_call_id = m.toolCallId;
            }
            // assistant 消息可能携带 tool_calls
            if (m.role === "assistant" && m.toolCalls) {
              msg.tool_calls = m.toolCalls;
            }
            return msg;
          }),
        ],
        tools: params.tools?.map((t) => ({
          type: "function",
          function: {
            name: t.name,
            description: t.description,
            parameters: t.parameters,
          },
        })),
        max_tokens: params.maxTokens,
        temperature: params.temperature,
      }),
    });

    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`API 请求失败 (HTTP ${response.status})`);
    }

    try {
      const data = (await response.json()) as Record<string, unknown>;
      const parsed = this.parseResponse(data);
      const ids = new Set<string>();
      if (
        typeof parsed.content !== "string" ||
        (!parsed.content.trim() && !parsed.toolCalls?.length)
      )
        throw new Error();
      for (const call of parsed.toolCalls ?? []) {
        if (
          typeof call.id !== "string" ||
          !call.id.trim() ||
          ids.has(call.id) ||
          typeof call.name !== "string" ||
          !call.name.trim() ||
          !call.args ||
          typeof call.args !== "object" ||
          Array.isArray(call.args)
        )
          throw new Error();
        ids.add(call.id);
      }
      return parsed;
    } catch {
      params.signal?.throwIfAborted();
      throw Object.assign(new Error("模型响应为空、截断或工具调用格式错误"), {
        code: "INVALID_RESPONSE",
      });
    }
  }

  private parseResponse(data: Record<string, unknown>): LLMResponse {
    const choices = data.choices as Array<Record<string, unknown>> | undefined;
    const choice = choices?.[0];
    if (choice?.finish_reason && !["stop", "tool_calls"].includes(String(choice.finish_reason)))
      throw new Error();
    const message = choice?.message as Record<string, unknown> | undefined;

    return {
      content: (message?.content as string) ?? "",
      toolCalls: (message?.tool_calls as Array<Record<string, unknown>> | undefined)?.map((tc) => ({
        id: tc.id as string,
        name: (tc.function as Record<string, unknown>).name as string,
        args: JSON.parse((tc.function as Record<string, unknown>).arguments as string),
      })),
      usage: data.usage
        ? {
            promptTokens: (data.usage as Record<string, number>).prompt_tokens,
            completionTokens: (data.usage as Record<string, number>).completion_tokens,
            totalTokens: (data.usage as Record<string, number>).total_tokens,
          }
        : undefined,
      model: (data.model as string) ?? this.config.model,
    };
  }
}
