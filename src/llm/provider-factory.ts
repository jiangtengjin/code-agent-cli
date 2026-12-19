import type { LLMConfig } from "../types/config.js";
import { OpenAICompatibleProvider } from "./adapters/openai-compat.js";
import type { LLMProvider } from "./provider.js";

import { modelEndpoint, resolveCredential } from "./endpoint.js";

export function createProviderForModelConfig(config: LLMConfig): LLMProvider {
  if (!config.model) {
    throw new Error("Model not configured");
  }

  const baseUrl = modelEndpoint(config);
  const apiKey = resolveCredential(config.apiKey);
  if (config.provider !== "ollama" && !apiKey) {
    throw new Error("API Key not configured, run code-agent init");
  }

  return new OpenAICompatibleProvider({
    model: config.model,
    baseUrl,
    apiKey: apiKey ?? "",
  });
}
