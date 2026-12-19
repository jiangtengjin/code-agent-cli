/**
 * 配置向导
 *
 * code-agent init 引导式配置流程：
 *   1. 选择模型厂商
 *   2. 输入 API Key
 *   3. 从厂商真实可用的模型列表中选择（拉取失败时回退到手动输入）
 *   4. 确认更新全局模型字段
 *   5. 自动写入全局配置文件
 *
 * 支持五个厂商预设：DeepSeek / Qwen / GLM / Ollama / 手动配置
 */

import * as readline from "node:readline";
import chalk from "chalk";
import {
  DEFAULT_BASE_URLS,
  canonicalEndpoint,
  isCredentialRef,
  resolveCredential,
} from "../llm/endpoint.js";
import { type DiscoveredModel, fetchAvailableModels } from "../llm/model-discovery.js";
import type { Config } from "../types/config.js";
import { redactText } from "../utils/redact.js";
import { getGlobalConfigPath, loadConfigFile, writeConfigFile } from "./manager.js";

/**
 * 逐行读取标准输入。
 *
 * 不用 `process.stdin.once("data")`：管道输入时一次 data 事件会带来全部行，
 * once 只取首行、后续 prompt 永久挂起，向导在非 TTY 下（CI、脚本化配置）
 * 因此不可用。
 *
 * 也不能对 readline 逐次 `once("line")`：readline 会持续推送缓冲的行，
 * 未被监听的行直接丢失。故用队列——行到达时若无人等待就入队，
 * prompt 优先从队列取。
 */
interface InputReader {
  lines: string[];
  waiters: ((line: string) => void)[];
  rl: readline.Interface;
  ended: boolean;
}

let reader: InputReader | undefined;

function getReader(): InputReader {
  if (reader) {
    return reader;
  }

  const state: InputReader = {
    lines: [],
    waiters: [],
    rl: readline.createInterface({ input: process.stdin, terminal: false }),
    ended: false,
  };

  state.rl.on("line", (line) => {
    const waiter = state.waiters.shift();
    if (waiter) {
      waiter(line.trim());
    } else {
      state.lines.push(line.trim());
    }
  });

  state.rl.on("close", () => {
    state.ended = true;
    // 输入流结束后仍在等待的 prompt 一律返回空串，由调用方走默认值
    while (state.waiters.length > 0) {
      state.waiters.shift()?.("");
    }
  });

  reader = state;
  return state;
}

function closeReader(): void {
  reader?.rl.close();
  reader = undefined;
}

/** 从标准输入读取一行文本。输入流结束时返回空串，由调用方走默认值。 */
async function promptInput(question: string): Promise<string> {
  process.stdout.write(question);

  const state = getReader();
  const buffered = state.lines.shift();
  if (buffered !== undefined) {
    return buffered;
  }

  if (state.ended) {
    return "";
  }

  return new Promise((resolve) => {
    state.waiters.push(resolve);
  });
}

/** 交互式选择列表 */
async function promptSelect(options: {
  message: string;
  options: { value: string; label: string; hint: string }[];
}): Promise<string> {
  console.log(chalk.dim(options.message));
  for (let i = 0; i < options.options.length; i++) {
    const opt = options.options[i];
    const isRecommended = opt.label.includes("推荐");
    const label = isRecommended ? `${opt.label} ${chalk.bold(chalk.yellow("[推荐]"))}` : opt.label;
    console.log(`  ${chalk.cyan(`${i + 1}.`)} ${label}`);
    console.log(`     ${chalk.dim(opt.hint)}`);
  }
  const answer = await promptInput(chalk.dim(`  输入编号 (1-${options.options.length}): `));
  const index = Number.parseInt(answer) - 1;
  if (index >= 0 && index < options.options.length) {
    return options.options[index].value;
  }
  console.log(chalk.yellow("  使用默认选项"));
  return options.options[0].value;
}

/**
 * 让用户从厂商真实可用的模型里选。
 *
 * 拉不到列表时回退到手动输入而非直接失败——厂商可能没实现 /models，
 * 或者用户网络受限，这两种情况都不该让配置流程中断。
 */
async function selectModel(
  provider: string,
  apiKey: string,
  baseUrl: string | undefined,
): Promise<string> {
  const fallback = getFallbackModel(provider);

  if (!baseUrl) {
    return promptModelManually(fallback);
  }

  console.log();
  console.log(chalk.dim("  正在获取可用模型列表..."));
  const result = await fetchAvailableModels({ baseUrl, apiKey });

  if (result.models.length === 0) {
    console.log(chalk.yellow(`  ${result.message ?? "无法获取模型列表"}`));
    return promptModelManually(fallback);
  }

  console.log();
  const chosen = await promptSelect({
    message: `  找到 ${result.models.length} 个可用模型，请选择：`,
    options: toModelOptions(result.models),
  });

  return chosen;
}

/**
 * 把发现结果转成选择列表项。
 *
 * 单独抽出是为了可测：selectModel 本身要读 stdin 和发网络请求，而这里的
 * 标注逻辑（哪个是最新、提供方怎么显示）才是真正会出错的部分。
 */
export function toModelOptions(
  models: DiscoveredModel[],
): { value: string; label: string; hint: string }[] {
  return models.map((model, index) => ({
    value: model.id,
    label: index === 0 ? `${model.id}（最新）` : model.id,
    hint: model.ownedBy ? `提供方 ${model.ownedBy}` : "",
  }));
}

async function promptModelManually(fallback: string): Promise<string> {
  const input = await promptInput(chalk.dim(`  输入模型名（回车使用 ${fallback}）: `));
  return input || fallback;
}

/** 拉取失败时的兜底模型名。仅作占位，用户可随时改配置。 */
export function getFallbackModel(provider: string): string {
  const models: Record<string, string> = {
    deepseek: "deepseek-v4-flash",
    qwen: "qwen-plus",
    glm: "glm-4.6",
    ollama: "qwen2.5-coder:7b",
  };
  return models[provider] ?? "deepseek-v4-flash";
}

/** 根据厂商返回默认 API Base URL */
export function getDefaultBaseUrlForProvider(provider: string): string | undefined {
  return DEFAULT_BASE_URLS[provider];
}

/**
 * 启动交互式配置向导。
 *
 * 返回是否成功写入配置，供调用方决定要不要接着进入对话界面。
 */
export async function setupWizard(): Promise<boolean> {
  try {
    const path = getGlobalConfigPath();
    const config = loadConfigFile(path);
    return await configure(config, path);
  } catch (error) {
    console.error(redactText(String(error)));
    return false;
  } finally {
    closeReader();
  }
}

async function configure(config: Config, path: string): Promise<boolean> {
  console.log();
  console.log(`  ${chalk.bold("╭──────────────────────────────╮")}`);
  console.log(
    `  ${chalk.bold("│")}  ${chalk.cyan("Code Agent - 配置向导")}       ${chalk.bold("│")}`,
  );
  console.log(
    `  ${chalk.bold("│")}  ${chalk.dim("1 分钟上手，开始编码智能体之旅")}  ${chalk.bold("│")}`,
  );
  console.log(`  ${chalk.bold("╰──────────────────────────────╯")}`);
  console.log();

  if (config.model)
    console.log(redactText(`当前模型 ${config.model.provider}/${config.model.model}`));

  // Step 1: 选择模型厂商
  const provider = await promptSelect({
    message: "选择模型厂商：",
    options: [
      {
        value: "deepseek",
        label: "DeepSeek",
        hint: "代码能力强，性价比高",
      },
      {
        value: "qwen",
        label: "阿里 Qwen",
        hint: "通义千问，推理能力强",
      },
      {
        value: "glm",
        label: "智谱 GLM",
        hint: "CodeGeeX 代码模型",
      },
      {
        value: "ollama",
        label: "Ollama (本地)",
        hint: "数据不出本机，免费使用",
      },
      {
        value: "custom",
        label: "手动配置",
        hint: "自定义 API 地址和模型",
      },
    ],
  });

  const baseUrl = canonicalEndpoint(
    provider === "custom"
      ? await promptInput(chalk.dim("输入 API Base URL: "))
      : (getDefaultBaseUrlForProvider(provider) ?? ""),
    provider,
  );
  const input =
    provider === "ollama"
      ? ""
      : await promptInput(
          chalk.dim("输入凭据引用（默认 $" + "{CODE_AGENT_API_KEY}），或仅本次使用的临时密钥: "),
        );
  const credential = provider === "ollama" ? "" : input || "$" + "{CODE_AGENT_API_KEY}";
  const apiKey = resolveCredential(credential);
  const model = await selectModel(provider, apiKey ?? "", baseUrl);
  const confirm = await promptInput(chalk.dim("保存此模型设置？(y/N): "));
  if (!/^y(es)?$/i.test(confirm)) return false;

  const next = { ...config.model, provider, model, baseUrl };
  next.apiKey = undefined;
  if (isCredentialRef(credential)) next.apiKey = credential;
  config.model = next;
  writeConfigFile(path, config);
  if (apiKey && !next.apiKey) {
    process.env.CODE_AGENT_API_KEY = apiKey;
    console.log("临时凭据仅在当前进程有效");
  }
  console.log(chalk.green(`配置完成，使用模型 ${redactText(model)}`));
  return true;
}
