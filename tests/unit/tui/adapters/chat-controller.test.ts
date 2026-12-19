import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { writeConfigFile } from "../../../../src/config/manager.js";
import { InteractionEventEmitter } from "../../../../src/interaction/emitter.js";
import type { ReviewFinding } from "../../../../src/interaction/events.js";
import type { LLMProvider } from "../../../../src/llm/provider.js";
import { createSessionState } from "../../../../src/session/runtime.js";
import { SessionStore } from "../../../../src/session/store.js";
import { ToolRegistry } from "../../../../src/tools/registry.js";
import { createTUIChatController } from "../../../../src/tui/adapters/chat-controller.js";
import { createShellStore } from "../../../../src/tui/shell/store.js";
import type { Config } from "../../../../src/types/config.js";

async function flushAsyncWork(): Promise<void> {
  await new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

const config: Config = {
  model: {
    provider: "deepseek",
    model: "deepseek-chat",
    apiKey: "sk-test",
  },
};

describe("createTUIChatController", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("submits a task and streams session, message, and task state into the shell store", async () => {
    const emitter = new InteractionEventEmitter();
    const store = createShellStore({ emitter });
    const provider: LLMProvider = {
      name: "test-provider",
      chat: vi.fn(async () => ({
        content: "Task completed from TUI",
        model: "deepseek-chat",
        usage: {
          promptTokens: 12,
          completionTokens: 8,
          totalTokens: 20,
        },
      })),
    };

    const controller = createTUIChatController(config, {
      eventEmitter: emitter,
      provider,
      toolRegistry: new ToolRegistry(),
      resolveWorkspace: async () => ({
        key: "workspace-a",
        path: "D:/JAVA/code-agent-cli",
      }),
      createTaskId: () => "task-1",
      createSessionId: () => "session-1",
      now: () => "2026-07-26T12:00:00.000Z",
    });

    await controller.submitTask("Build unified TUI");

    expect(provider.chat).toHaveBeenCalledTimes(1);
    expect(store.getState().currentSession).toMatchObject({
      id: "session-1",
      title: "Build unified TUI",
      workspacePath: "D:/JAVA/code-agent-cli",
      status: "idle",
      turnCount: 1,
      latestUserPreview: "Build unified TUI",
      latestAssistantPreview: "Task completed from TUI",
    });
    expect(store.getState().chat.messages.map((message) => message.text)).toEqual([
      "Build unified TUI",
      "Task completed from TUI",
    ]);
    expect(store.getState().tasks).toEqual([
      expect.objectContaining({
        id: "task-1",
        title: "Build unified TUI",
        status: "completed",
        mode: "normal",
      }),
    ]);
    store.dispose();
  });

  it("rejects concurrent submissions and preserves the running task state", async () => {
    const emitter = new InteractionEventEmitter();
    const store = createShellStore({ emitter });
    let releaseTask = () => undefined;
    const provider: LLMProvider = {
      name: "test-provider",
      chat: vi.fn(
        () =>
          new Promise((resolve) => {
            releaseTask = () => {
              resolve({
                content: "Finished first task",
                model: "deepseek-chat",
              });
            };
          }),
      ),
    };

    const controller = createTUIChatController(config, {
      eventEmitter: emitter,
      provider,
      toolRegistry: new ToolRegistry(),
      resolveWorkspace: async () => ({
        key: "workspace-a",
        path: "D:/JAVA/code-agent-cli",
      }),
      createTaskId: () => "task-1",
      createSessionId: () => "session-1",
      now: () => "2026-07-26T12:00:00.000Z",
    });

    const firstSubmission = controller.submitTask("First task");
    await flushAsyncWork();

    expect(store.getState().tasks).toEqual([
      expect.objectContaining({
        id: "task-1",
        title: "First task",
        status: "running",
      }),
    ]);

    await expect(controller.submitTask("Second task")).rejects.toThrow(
      "A task is already running in the TUI shell.",
    );

    releaseTask();
    await firstSubmission;

    expect(store.getState().tasks).toEqual([
      expect.objectContaining({
        id: "task-1",
        title: "First task",
        status: "completed",
      }),
    ]);
    expect(provider.chat).toHaveBeenCalledTimes(1);
    store.dispose();
  });

  it("waits for approval commands before continuing a risky tool call", async () => {
    const emitter = new InteractionEventEmitter();
    const store = createShellStore({ emitter });
    const provider: LLMProvider = {
      name: "test-provider",
      chat: vi
        .fn()
        .mockResolvedValueOnce({
          content: "Need approval",
          model: "deepseek-chat",
          toolCalls: [
            {
              id: "tool-call-1",
              name: "write_file",
              args: {
                path: "src/tui/app.tsx",
              },
            },
          ],
        })
        .mockResolvedValueOnce({
          content: "Approved and finished",
          model: "deepseek-chat",
        }),
    };
    const toolRegistry = new ToolRegistry();
    toolRegistry.register({
      name: "write_file",
      description: "Writes a file",
      parameters: {},
      requiresConfirm: true,
      execute: vi.fn(async () => ({
        success: true,
      })),
    });

    const controller = createTUIChatController(config, {
      eventEmitter: emitter,
      provider,
      toolRegistry,
      resolveWorkspace: async () => ({
        key: "workspace-a",
        path: "D:/JAVA/code-agent-cli",
      }),
      createTaskId: () => "task-approval",
      createSessionId: () => "session-approval",
      now: () => "2026-07-26T12:10:00.000Z",
    });

    const submission = controller.submitTask("Write the app file");
    await flushAsyncWork();

    const id=store.getState().approvals.items[0].id;
    expect(id).not.toBe("tool-call-1");
    expect(store.getState().approvals.items).toEqual([
      expect.objectContaining({
        id,
        status: "pending",
        title: "Confirm write_file",
      }),
    ]);
    expect(store.getState().tasks).toEqual([
      expect.objectContaining({
        id: "task-approval",
        status: "awaiting_approval",
      }),
    ]);

    await expect(controller.executeCommand("/approve "+id)).resolves.toMatchObject({
      handled: true,
      note: "approved: "+id,
    });
    await submission;

    expect(store.getState().approvals.items).toEqual([
      expect.objectContaining({
        id,
        status: "approved_once",
      }),
    ]);
    expect(store.getState().tasks).toEqual([
      expect.objectContaining({
        id: "task-approval",
        status: "completed",
      }),
    ]);
    expect(store.getState().chat.messages.at(-1)?.text).toBe("Approved and finished");
    store.dispose();
  });

  it("loads the resume scene catalog and restores a matching session", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "code-agent-tui-resume-"));
    try {
      const sessionStore = new SessionStore(tempDir);
      const sessionState = createSessionState({
        sessionId: "resume-session-1",
        kind: "interactive",
        mode: "plan",
        workspaceKey: "workspace-a",
        workspacePath: "D:/JAVA/code-agent-cli",
        now: "2026-07-25T10:00:00.000Z",
      });
      sessionState.messages = [
        {
          role: "user",
          content: "Fix auth timeout",
        },
        {
          role: "assistant",
          content: "Investigating auth timeout",
        },
      ];
      sessionState.title = "";
      await sessionStore.saveSession(sessionState);

      const emitter = new InteractionEventEmitter();
      const store = createShellStore({ emitter });
      const controller = createTUIChatController(config, {
        eventEmitter: emitter,
        resolveWorkspace: async () => ({
          key: "workspace-a",
          path: "D:/JAVA/code-agent-cli",
        }),
        sessionsStorePath: tempDir,
        now: () => "2026-07-26T12:20:00.000Z",
      });

      await controller.initialize({
        initialScene: "resume",
      });

      expect(store.getState().resumeCatalog?.items).toHaveLength(1);
      expect(store.getState().resumeCatalog?.items[0]).toMatchObject({
        id: "resume-session-1",
        title: "Fix auth timeout",
      });

      await expect(controller.executeCommand("/resume fix auth")).resolves.toMatchObject({
        handled: true,
        navigateTo: "chat",
      });

      expect(store.getState().currentSession).toMatchObject({
        id: "resume-session-1",
        title: "Fix auth timeout",
        mode: "plan",
      });
      expect(store.getState().chat.messages.map((message) => message.text)).toEqual([
        "Fix auth timeout",
        "Investigating auth timeout",
      ]);
      store.dispose();
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("restores a matching session across workspaces when resumeAll is enabled", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "code-agent-tui-resume-all-"));
    try {
      const sessionStore = new SessionStore(tempDir);
      const sessionState = createSessionState({
        sessionId: "resume-session-cross-workspace",
        kind: "interactive",
        mode: "edit",
        workspaceKey: "workspace-b",
        workspacePath: "D:/JAVA/other-workspace",
        now: "2026-07-25T11:00:00.000Z",
      });
      sessionState.messages = [
        {
          role: "user",
          content: "Fix auth timeout",
        },
        {
          role: "assistant",
          content: "Loaded from another workspace",
        },
      ];
      sessionState.title = "";
      await sessionStore.saveSession(sessionState);

      const emitter = new InteractionEventEmitter();
      const store = createShellStore({ emitter });
      const controller = createTUIChatController(config, {
        eventEmitter: emitter,
        resolveWorkspace: async () => ({
          key: "workspace-a",
          path: "D:/JAVA/code-agent-cli",
        }),
        sessionsStorePath: tempDir,
        now: () => "2026-07-26T12:25:00.000Z",
      });

      await controller.initialize({
        startOptions: {
          resumeAll: true,
          resumeQuery: "fix auth",
        },
      });

      expect(store.getState().currentSession).toMatchObject({
        id: "resume-session-cross-workspace",
        title: "Fix auth timeout",
        workspacePath: "D:/JAVA/other-workspace",
        mode: "edit",
      });
      expect(store.getState().chat.messages.map((message) => message.text)).toEqual([
        "Fix auth timeout",
        "Loaded from another workspace",
      ]);
      store.dispose();
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("forks the matched session during initialization when resumeFork is enabled", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "code-agent-tui-resume-fork-"));
    try {
      const sessionStore = new SessionStore(tempDir);
      const sessionState = createSessionState({
        sessionId: "resume-session-parent",
        kind: "interactive",
        mode: "plan",
        workspaceKey: "workspace-a",
        workspacePath: "D:/JAVA/code-agent-cli",
        now: "2026-07-25T12:00:00.000Z",
      });
      sessionState.messages = [
        {
          role: "user",
          content: "Fix auth timeout",
        },
        {
          role: "assistant",
          content: "Parent session content",
        },
      ];
      sessionState.title = "";
      await sessionStore.saveSession(sessionState);

      const emitter = new InteractionEventEmitter();
      const store = createShellStore({ emitter });
      const controller = createTUIChatController(config, {
        eventEmitter: emitter,
        resolveWorkspace: async () => ({
          key: "workspace-a",
          path: "D:/JAVA/code-agent-cli",
        }),
        sessionsStorePath: tempDir,
        createSessionId: () => "resume-session-fork",
        now: () => "2026-07-26T12:27:00.000Z",
      });

      await controller.initialize({
        startOptions: {
          resumeFork: true,
          resumeQuery: "fix auth",
        },
      });

      expect(store.getState().currentSession).toMatchObject({
        id: "resume-session-fork",
        title: "Fix auth timeout",
        parentSessionId: "resume-session-parent",
        mode: "plan",
      });
      expect(store.getState().chat.messages.map((message) => message.text)).toEqual([
        "Fix auth timeout",
        "Parent session content",
      ]);

      const forkedState = await sessionStore.loadSession("resume-session-fork");
      expect(forkedState).toMatchObject({
        sessionId: "resume-session-fork",
        parentSessionId: "resume-session-parent",
        workspaceKey: "workspace-a",
      });
      store.dispose();
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("edits, validates, and saves config from shell commands", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "code-agent-tui-config-"));
    const configPath = join(tempDir, "config.jsonc");
    writeConfigFile(configPath,{model:{...config.model!,apiKey:"${CODE_AGENT_API_KEY}"}});

    const emitter = new InteractionEventEmitter();
    const store = createShellStore({ emitter });
    const controller = createTUIChatController(config, {
      eventEmitter: emitter,
      configPath,
      now: () => "2026-07-26T12:30:00.000Z",
    });

    await controller.initialize({
      initialScene: "settings",
    });

    expect(store.getState().configSnapshot).toMatchObject({
      filePath: configPath,
      dirty: false,
      config: expect.objectContaining({
        model: expect.objectContaining({
          model: "deepseek-chat",
        }),
      }),
    });

    await expect(
      controller.executeCommand('/config set model.model "qwen-plus"'),
    ).resolves.toMatchObject({
      handled: true,
      note: "config updated: model.model",
    });

    expect(store.getState().configSnapshot).toMatchObject({
      dirty: true,
      diff: expect.stringContaining('+    "model": "qwen-plus"'),
    });

    await expect(controller.executeCommand("/config save")).resolves.toMatchObject({
      handled: true,
      note: "config saved",
    });

    const savedConfig = JSON.parse(await readFile(configPath, "utf8"));
    expect(savedConfig.model.model).toBe("qwen-plus");
    expect(store.getState().configSnapshot?.dirty).toBe(false);
    store.dispose();
    await rm(tempDir, { recursive: true, force: true });
  });

  it("runs a review command and publishes findings into shell state", async () => {
    const emitter = new InteractionEventEmitter();
    const store = createShellStore({ emitter });
    const findings: ReviewFinding[] = [
      {
        id: "finding-1",
        severity: "medium",
        title: "Missing tests",
        summary: "src/tui/app.tsx changed without matching tests",
        filePath: "src/tui/app.tsx",
      },
    ];
    const controller = createTUIChatController(config, {
      eventEmitter: emitter,
      reviewScanner: vi.fn(async () => findings),
      now: () => "2026-07-26T12:40:00.000Z",
    });

    await expect(controller.executeCommand("/review")).resolves.toMatchObject({
      handled: true,
      navigateTo: "review",
      note: "review findings: 1",
    });

    expect(store.getState().reviewFindings).toEqual(findings);
    store.dispose();
  });

  it("delegates to a sub agent and keeps its tool calls out of the main timeline", async () => {
    const emitter = new InteractionEventEmitter();
    const store = createShellStore({ emitter });
    const chat = vi
      .fn()
      // 主 agent 决定委派
      .mockResolvedValueOnce({
        content: "",
        model: "deepseek-chat",
        toolCalls: [
          {
            id: "call-1",
            name: "spawn_agent",
            args: { agent_type: "code-explorer", task: "查找 ToolRegistry 注册点" },
          },
        ],
      })
      // 子 agent 先调工具
      .mockResolvedValueOnce({
        content: "",
        model: "deepseek-chat",
        toolCalls: [{ id: "child-1", name: "grep_search", args: { pattern: "register" } }],
      })
      // 子 agent 给结论
      .mockResolvedValueOnce({ content: "在 registry.ts:6", model: "deepseek-chat" })
      // 主 agent 汇总
      .mockResolvedValueOnce({ content: "已确认注册点在 registry.ts:6", model: "deepseek-chat" });

    const toolRegistry = new ToolRegistry();
    toolRegistry.register({
      name: "grep_search",
      description: "Search",
      parameters: { type: "object", properties: {} },
      execute: vi.fn(async () => ({ success: true, data: "1 match" })),
    });

    const controller = createTUIChatController(config, {
      eventEmitter: emitter,
      provider: { name: "test-provider", chat },
      toolRegistry,
      agentDefinitions: [
        {
          name: "code-explorer",
          description: "定位实现",
          systemPrompt: "你是探索专家",
          maxIterations: 5,
          source: "project",
        },
      ],
      resolveWorkspace: async () => ({ key: "workspace-a", path: "D:/JAVA/code-agent-cli" }),
      createTaskId: () => "task-1",
      createSessionId: () => "session-1",
      now: () => "2026-08-27T12:00:00.000Z",
    });

    await controller.submitTask("ToolRegistry 在哪注册");
    await flushAsyncWork();

    const state = store.getState();

    // 子 agent 的 grep_search 不出现在主时间线，只有 spawn_agent 本身出现
    expect(state.chat.tools.map((tool) => tool.name)).toEqual(["spawn_agent"]);

    // 子 agent 的进展折叠成独立 task 行
    const subAgentTask = state.tasks.find((task) => task.id !== "task-1");
    expect(subAgentTask).toMatchObject({ status: "completed" });
    expect(subAgentTask?.title).toContain("code-explorer");

    store.dispose();
  });

  it("omits spawn_agent when no agent definitions are available", async () => {
    const emitter = new InteractionEventEmitter();
    const chat = vi.fn(async () => ({ content: "done", model: "deepseek-chat" }));
    const controller = createTUIChatController(config, {
      eventEmitter: emitter,
      provider: { name: "test-provider", chat },
      toolRegistry: new ToolRegistry(),
      agentDefinitions: [],
      resolveWorkspace: async () => ({ key: "workspace-a", path: "D:/JAVA/code-agent-cli" }),
      createTaskId: () => "task-1",
      createSessionId: () => "session-1",
      now: () => "2026-08-27T12:00:00.000Z",
    });

    await controller.submitTask("hi");

    const exposed = chat.mock.calls[0][0].tools ?? [];
    expect(exposed.map((entry: { name: string }) => entry.name)).not.toContain("spawn_agent");
  });

  it("omits spawn_agent when agents are disabled in config", async () => {
    const emitter = new InteractionEventEmitter();
    const chat = vi.fn(async () => ({ content: "done", model: "deepseek-chat" }));
    const controller = createTUIChatController(
      { ...config, agents: { enabled: false } },
      {
        eventEmitter: emitter,
        provider: { name: "test-provider", chat },
        toolRegistry: new ToolRegistry(),
        agentDefinitions: [
          {
            name: "code-explorer",
            description: "定位实现",
            maxIterations: 5,
            source: "project",
          },
        ],
        resolveWorkspace: async () => ({ key: "workspace-a", path: "D:/JAVA/code-agent-cli" }),
        createTaskId: () => "task-1",
        createSessionId: () => "session-1",
          now: () => "2026-08-27T12:00:00.000Z",
      },
    );

    await controller.submitTask("hi");

    const exposed = chat.mock.calls[0][0].tools ?? [];
    expect(exposed.map((entry: { name: string }) => entry.name)).not.toContain("spawn_agent");
  });

  it("accepts Chinese plan approval and rejection keywords", async () => {
    // 这两组关键词曾因编码损坏失效（GBK 误读），且无测试覆盖，故长期潜伏。
    // 用中文「取消」走一遍拒绝分支，防止再次回归。
    const emitter = new InteractionEventEmitter();
    const store = createShellStore({ emitter });
    const chat = vi.fn(async () => ({
      content: "PLAN\n1. 改造 registry",
      model: "deepseek-chat",
    }));

    const controller = createTUIChatController(
      { ...config, mode: "plan" },
      {
        eventEmitter: emitter,
        provider: { name: "test-provider", chat },
        toolRegistry: new ToolRegistry(),
        agentDefinitions: [],
        resolveWorkspace: async () => ({ key: "workspace-a", path: "D:/JAVA/code-agent-cli" }),
        createTaskId: () => "task-plan",
        createSessionId: () => "session-plan",
        now: () => "2026-08-27T13:00:00.000Z",
      },
    );

    // 第一轮产出待审批计划
    await controller.submitTask("重构 registry");
    expect(store.getState().currentSession?.status).toBe("awaiting_plan_approval");

    const callsBeforeCancel = chat.mock.calls.length;

    // 中文「取消」应命中拒绝分支：不再调用 provider，且状态回到 idle
    const result = await controller.submitTask("取消");

    expect(result.detail).toContain("PLAN_DISCARDED");
    expect(result.status).toBe("cancelled");
    expect(chat).toHaveBeenCalledTimes(callsBeforeCancel);
    expect(store.getState().currentSession?.status).toBe("idle");

    store.dispose();
  });
});
