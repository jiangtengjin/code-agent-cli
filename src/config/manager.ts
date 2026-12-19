/**
 * 配置读写管理器
 *
 * 负责配置文件的读取、写入和路径管理。
 * 支持 JSONC 格式（含注释的 JSON），兼容 Cursor/Cline 配置格式。
 *
 * 配置文件位置：
 *   全局：~/.config/code-agent/config.jsonc
 *   项目：{project_root}/.code-agent.jsonc
 */

import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { type ParseError, applyEdits, modify, parse } from "jsonc-parser";
import { isCredentialRef, modelEndpoint, sameTarget } from "../llm/endpoint.js";
import type { Config, LLMConfig } from "../types/config.js";
import { registerCredentials } from "../utils/redact.js";
import { validateConfig } from "./schema.js";

export function getGlobalConfigPath(): string {
  return join(homedir(), ".config", "code-agent", "config.jsonc");
}

export function getDefaultSessionsStorePath(): string {
  return join(homedir(), ".config", "code-agent", "sessions");
}

export function getProjectConfigPath(cwd: string): string | null {
  const projectPath = join(cwd, ".code-agent.jsonc");
  return existsSync(projectPath) ? projectPath : null;
}

function safeKey(key: string): void {
  if (!key || ["constructor", "__proto__", "prototype"].includes(key) || /\p{Cc}/u.test(key)) {
    throw new Error("非法配置字段");
  }
}

function assertSafe(value: unknown): void {
  if (!value || typeof value !== "object") return;
  for (const [key, item] of Object.entries(value)) {
    safeKey(key);
    assertSafe(item);
  }
}

export function parseConfig(content: string): Config {
  const errors: ParseError[] = [];
  const result = parse(content, errors, { allowTrailingComma: true });
  if (errors.length) {
    const lines = content.slice(0, errors[0].offset).split(/\r?\n/);
    throw new Error(
      `配置文件解析错误，行 ${lines.length} 列 ${lines[lines.length - 1].length + 1}`,
    );
  }
  assertSafe(result);
  validateConfig(result, true);
  return result as Config;
}

const originals = new WeakMap<Config, string>();
function rawConfig(path: string): string {
  return existsSync(path) ? readFileSync(path, "utf8") : "{}";
}

export function loadConfigFile(path: string): Config {
  const content = rawConfig(path);
  const config = parseConfig(content);
  registerCredentials(config);
  originals.set(config, content);
  return config;
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// Apply only changed leaves. Whole-object serialization loses comments and extension fields.
function edit(text: string, path: string[], before: unknown, after: unknown): string {
  if (isDeepStrictEqual(before, after)) return text;
  if (record(before) && record(after)) {
    let updated = text;
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      updated = edit(updated, [...path, key], before[key], after[key]);
    }
    return updated;
  }
  return applyEdits(text, modify(text, path, after, {}));
}

function checkCredentials(prev: LLMConfig | undefined, next: LLMConfig): void {
  if (next.baseUrl || next.provider) modelEndpoint(next);
  if (prev && !sameTarget(prev, next) && prev.apiKey === next.apiKey) next.apiKey = undefined;
  if (next.apiKey !== undefined && next.apiKey !== prev?.apiKey && !isCredentialRef(next.apiKey)) {
    throw new Error("密钥仅可保存为授权的环境变量引用，例如 $" + "{CODE_AGENT_API_KEY}");
  }
}

export function writeConfigFile(
  filePath: string,
  config: Config,
  expected = originals.get(config),
): void {
  const original = expected ?? rawConfig(filePath);
  const before = parseConfig(original);
  const next = structuredClone(config);
  assertSafe(next);
  validateConfig(next, true);
  if (next.model) checkCredentials(before.model, next.model);
  for (const [name, model] of Object.entries(next.models ?? {}))
    checkCredentials(before.models?.[name], model);
  for (const [name, server] of Object.entries(next.mcpServers ?? {})) {
    for (const [key, value] of Object.entries(server.env ?? {})) {
      if (before.mcpServers?.[name]?.env?.[key] !== value && !isCredentialRef(value))
        throw new Error("MCP 环境变量只接受凭据引用");
    }
  }
  const updated = edit(original, [], before, next);
  parseConfig(updated);
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const temp = `${filePath}.${randomUUID()}.tmp`;
  writeFileSync(temp, updated, { flag: "wx", mode: 0o600 });
  try {
    if (rawConfig(filePath) !== original) throw new Error("配置已被外部修改，请重新载入后保存");
    renameSync(temp, filePath);
    originals.set(config, updated);
  } finally {
    if (existsSync(temp)) unlinkSync(temp);
  }
}

export function updateConfigField(file: string, key: string, value: unknown): void {
  const config = loadConfigFile(file);
  const parts = key.split(".");
  for (const name of parts) safeKey(name);
  let obj = config as Record<string, unknown>;
  while (parts.length > 1) {
    const part = parts.shift() as string;
    if (!Object.hasOwn(obj, part)) obj[part] = {};
    const next = obj[part];
    if (!record(next)) throw new Error("不能修改非对象配置项的子字段");
    obj = next;
  }
  obj[parts[0]] = value;
  writeConfigFile(file, config);
}

export function configExists(): boolean {
  return existsSync(getGlobalConfigPath());
}
