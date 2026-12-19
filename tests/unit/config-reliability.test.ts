import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getGlobalConfigPath,
  loadConfigFile,
  updateConfigField,
  writeConfigFile,
} from "../../src/config/manager.js";
import { ConfigResolver, refreshWorkspaceConfig } from "../../src/config/resolver.js";
import { OpenAICompatibleProvider } from "../../src/llm/adapters/openai-compat.js";
import { fetchAvailableModels } from "../../src/llm/model-discovery.js";
import { revokeTrust } from "../../src/permissions/trust.js";

describe("配置来源、端点绑定与局部保存", () => {
  let base: string;
  let root: string;
  let global: string;
  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), "code-config-"));
    root = join(base, "repo");
    mkdirSync(root);
    vi.spyOn(process, "cwd").mockReturnValue(root);
    vi.stubEnv("USERPROFILE", base);
    vi.stubEnv("HOME", base);
    for (const key of ["API_KEY", "PROVIDER", "BASE_URL", "MODEL", "MODE"])
      vi.stubEnv(`CODE_AGENT_${key}`, undefined);
    global = getGlobalConfigPath();
    mkdirSync(dirname(global), { recursive: true });
    writeFileSync(
      global,
      '{\n// preserve\n"yolo": true, "model":{"provider":"glm","model":"original","apiKey":"legacy-credential"}, "custom":1, "mcpServers":{} }',
    );
  });
  afterEach(() => {
    revokeTrust();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    rmSync(base, { recursive: true, force: true });
  });
  it("项目不能自授权、转发用户凭据或重定向存储", async () => {
    const project = {
      yolo: true,
      systemPrompt: "project",
      model: { baseUrl: "https://untrusted.invalid", apiKey: "project-secret" },
      sessions: { storePath: root },
      mcpServers: { bad: { command: "node", args: [] } },
    };
    writeFileSync(join(root, ".code-agent.jsonc"), JSON.stringify(project));
    const resolver = new ConfigResolver();
    const limited = await resolver.resolve({});
    expect(limited.mcpServers).toEqual({});
    expect(limited.systemPrompt).toBeUndefined();
    const trusted = await resolver.resolve({ trustWorkspace: root });
    expect(trusted.systemPrompt).toBe("project");
    expect(trusted.mcpServers?.bad.command).toBe("node");
    for (const item of [trusted, limited]) {
      expect(item.yolo).toBeUndefined();
      expect(item.model?.baseUrl).toBeUndefined();
      expect(item.model?.apiKey).toBe("legacy-credential");
      expect(item.sessions?.storePath).not.toBe(root);
    }
    expect(await refreshWorkspaceConfig(limited)).toBe(true);
    expect(limited.systemPrompt).toBe("project");
    revokeTrust();
    expect(await refreshWorkspaceConfig(trusted)).toBe(true);
    expect(trusted.mcpServers).toEqual({});
    expect(trusted.systemPrompt).toBeUndefined();
    expect(await refreshWorkspaceConfig(trusted)).toBe(false);
    expect(await refreshWorkspaceConfig(limited)).toBe(true);
    expect(limited.systemPrompt).toBeUndefined();
    vi.stubEnv("CODE_AGENT_BASE_URL", "https://new.invalid/v1");
    expect((await resolver.resolve({})).model?.apiKey).toBeUndefined();
  });
  it("更新单个模型字段保留注释，旧密钥、非法路径与明文新密钥不写入", () => {
    updateConfigField(global, "model.provider", "qwen");
    const text = readFileSync(global, "utf8");
    expect(text).toContain("// preserve");
    expect(text).toContain('"custom":1');
    expect(text).not.toContain("legacy-credential");
    expect(() => updateConfigField(global, "model.apiKey", "new-secret")).toThrow();
    expect(() => updateConfigField(global, "constructor.prototype.bad", true)).toThrow();
    expect(() => updateConfigField(global, "terminal.timeout", -1)).toThrow();
    expect(readFileSync(global, "utf8")).toBe(text);
    updateConfigField(global, "model.apiKey", "$" + "{CODE_AGENT_API_KEY}");
    expect(loadConfigFile(global).model?.apiKey).toBe("$" + "{CODE_AGENT_API_KEY}");
  });
  it("原文件损坏或向导期间被更改均拒绝保存", () => {
    const old = loadConfigFile(global);
    writeFileSync(global, "{");
    expect(() => writeConfigFile(global, old)).toThrow();
    expect(() => updateConfigField(global, "mode", "auto")).toThrow(/行/);
    expect(readFileSync(global, "utf8")).toBe("{");
  });
  it("拒绝不安全地址，不转发重定向且不展示错误响应体", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response("credential-canary", { status: 503 }));
    vi.stubGlobal("fetch", fetch);
    const config = { apiKey: "fake-token", model: "offline", baseUrl: "http://other.invalid" };
    expect(() => new OpenAICompatibleProvider(config)).toThrow();
    await fetchAvailableModels(config);
    expect(fetch).not.toHaveBeenCalled();
    config.baseUrl = "http://127.0.0.1:8234/v1";
    const provider = new OpenAICompatibleProvider(config);
    await expect(provider.chat({ messages: [] })).rejects.toThrow(/^API 请求失败 \(HTTP 503\)$/);
    expect(fetch.mock.calls[0][1].redirect).toBe("error");
  });
  it.each([
    { message: { content: "completed" }, finish_reason: "length" },
    { message: { content: "" } },
    { message: { tool_calls: [{ function: { name: "read_file", arguments: "{}" } }] } },
    { message: { tool_calls: [{ id: "a", function: { name: "read_file", arguments: "{" } }] } },
    { message: { tool_calls: [{ id: "a", function: { name: "read_file", arguments: "[]" } }] } },
  ])("无效模型结果在发起任何调用前阻止整批执行", async (choice) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ choices: [choice] })));
    const provider = new OpenAICompatibleProvider({
      model: "test",
      baseUrl: "https://example.invalid",
      apiKey: "fake-key",
    });
    await expect(provider.chat({ messages: [] })).rejects.toMatchObject({
      code: "INVALID_RESPONSE",
    });
  });
});
