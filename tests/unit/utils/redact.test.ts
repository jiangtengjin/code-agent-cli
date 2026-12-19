import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { format } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configGet, configList, configSet } from "../../../src/cli/config.js";
import { mcpList } from "../../../src/cli/mcp.js";
import { getGlobalConfigPath } from "../../../src/config/manager.js";
import { InteractionEventBridge } from "../../../src/interaction/bridge.js";
import { InteractionEventEmitter } from "../../../src/interaction/emitter.js";
import { exportSession } from "../../../src/session/recovery.js";
import {
  createSessionState,
  createSessionSummary,
  deriveSessionTitle,
} from "../../../src/session/runtime.js";
import { SessionStore } from "../../../src/session/store.js";
import { debug, error, setDebug } from "../../../src/utils/logger.js";
import {
  containsSecret,
  redact,
  redactText,
  registerCredentials,
  registerSecret,
} from "../../../src/utils/redact.js";

const key = 'canary-begin"带引号\\路径\ncanary-end';
const env = "env-canary-e36384";
const hidden = "hidden-osc-canary";
const control = `\x1b]0;标题${hidden}\x07\x1b[34m保留正文\x1b[0m\x1b]8;;链接\x1b\\`;
const model = { provider: "glm", model: "offline", apiKey: key };
const config = {
  model,
  mcpServers: { demo: { command: "node", args: ["server.cjs"], env: { VARIABLE: env } } },
};
const credentials =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: Detect terminal ESC in captured output.
  /canary-begin|canary-end|env-canary|hidden-osc|orphan-canary|field-canary|\x1b|\\u001b/i;
const mask = "[REDACTED]";

describe("R11 展示、诊断与落盘脱敏", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "redaction-"));
    vi.stubEnv("HOME", root);
    vi.stubEnv("USERPROFILE", root);
  });
  afterEach(async () => {
    setDebug(false);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  it("转义多层 JSON 后仍保留参数结构，副本不修改原始值", () => {
    registerSecret(key);
    const request = {
      name: "mcp_lookup",
      headers: { Authorization: "Bearer field-canary" },
      payload: key,
      env: { SERVICE: "field-canary" },
    };
    const before = JSON.stringify(request);
    const args = JSON.stringify({ request: before });
    const cleaned = JSON.parse(redactText(args));
    expect(JSON.parse(cleaned.request)).toEqual({
      name: "mcp_lookup",
      headers: { Authorization: mask },
      payload: mask,
      env: { SERVICE: mask },
    });
    expect(redactText(`request failed: ${args}`)).not.toMatch(credentials);
    expect(containsSecret(args)).toBe(true);
    expect(JSON.stringify(request)).toEqual(before);
    expect(redactText(control)).toBe("保留正文");
    expect(redactText("HTTP 401 Authorization: Bearer field-canary")).not.toMatch(credentials);
    expect(redactText(`abc\x1bP${hidden}\x1b\\def`)).toBe("abcdef");
  });

  it("配置查看、MCP、异常、调试日志与子任务事件不显示密钥或控制序列", async () => {
    await mkdir(dirname(getGlobalConfigPath()), { recursive: true });
    await writeFile(getGlobalConfigPath(), JSON.stringify(config));
    const output: string[] = [];
    const capture = (...args: unknown[]) => {
      output.push(format(...args));
    };
    vi.spyOn(console, "error").mockImplementation(capture);
    vi.spyOn(console, "log").mockImplementation(capture);
    configGet("model.apiKey");
    configList();
    configSet("model.apiKey", "field-canary");
    mcpList();
    setDebug(true);
    debug({ config, command: JSON.stringify({ text: key }) });
    error(new Error(`HTTP 503 ${key} ${env} ${control}`));
    const emitter = new InteractionEventEmitter();
    emitter.on((event) => output.push(JSON.stringify(event)));
    const bridge = new InteractionEventBridge(emitter);
    bridge.configSnapshotUpdated({
      filePath: "config.jsonc",
      config,
      dirty: false,
      updatedAt: "now",
    });
    const child = bridge.forAgent({ agentId: "child" });
    child.taskUpdated({ id: "step", title: key, status: "failed", detail: control });
    child.toolFinished(
      { id: "c1", name: "mcp_lookup", args: { Authorization: "field-canary", env: { ID: env } } },
      { success: false, error: JSON.stringify({ response: key }) },
    );
    const joined = output.join("\n");
    expect(joined).not.toMatch(credentials);
    expect(joined).toContain("HTTP 503");
    expect(joined).toContain("保留正文");
    expect(joined).toContain("child");
    expect(joined).toContain(mask);
    expect(model.apiKey).toBe(key);
  });

  it("先脱敏再截断标题，升级快照、索引、事件、残行与导出均无明文", async () => {
    registerCredentials(config);
    const state = createSessionState({
      sessionId: "S1",
      kind: "interactive",
      mode: "normal",
      workspaceKey: "A",
      workspacePath: root,
    });
    state.title = "";
    state.messages = [
      { role: "user", content: "用".repeat(45) + key + control },
      {
        role: "assistant",
        content: "答".repeat(65) + key + env,
        toolCalls: [
          {
            id: "c1",
            type: "function",
            function: {
              name: "mcp_lookup",
              arguments: JSON.stringify({ key, Authorization: "field-canary" }),
            },
          },
        ],
      },
      { role: "tool", toolCallId: "c1", content: JSON.stringify({ error: key }) },
    ];
    expect(deriveSessionTitle(state)).toContain(mask);
    expect(JSON.stringify(createSessionSummary(state))).not.toMatch(credentials);
    state.title = key + control;
    const dir = join(root, "sessions", state.sessionId);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "state.json"), JSON.stringify(state, null, 2));
    await writeFile(join(dir, "transcript.jsonl"), '{"message":{"content":"orphan-canary');
    const store = new SessionStore(root);
    const loaded = await store.loadSession(state.sessionId);
    expect(loaded?.title).toBe(`${mask}保留正文`);
    await store.saveSession(state);
    for (const message of state.messages) {
      await store.appendEvent(state.sessionId, {
        type: "message",
        message,
        createdAt: state.createdAt,
      });
    }
    const paths = [
      join(root, "index.json"),
      ...(await readdir(dir)).map((name) => join(dir, name)),
    ];
    expect(paths).toContain(join(dir, "state.v1.json"));
    expect(paths.some((name) => name.endsWith(".partial"))).toBe(true);
    for (const path of paths) {
      const content = await readFile(path, "utf8");
      expect(content, path).not.toMatch(credentials);
      if (!path.endsWith(".jsonl")) expect(() => JSON.parse(content), path).not.toThrow();
    }
    const backup = JSON.parse(await readFile(join(dir, "state.v1.json"), "utf8"));
    expect(backup.messages).toHaveLength(3);
    expect(JSON.parse(backup.messages[1].toolCalls[0].function.arguments)).toEqual({
      key: mask,
      Authorization: mask,
    });
    expect(exportSession(state)).not.toMatch(credentials);
    expect(state.title).toBe(key + control);
    expect(redact(state).title).toBe(`${mask}保留正文`);
  });
});
