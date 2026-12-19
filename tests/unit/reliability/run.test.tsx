import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { render } from "ink-testing-library";
import stripAnsi from "strip-ansi";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InteractionEventEmitter } from "../../../src/interaction/emitter.js";
import type { LLMProvider } from "../../../src/llm/provider.js";
import { NormalModeHandler } from "../../../src/modes/normal.js";
import { createTaskTiming } from "../../../src/session/execution.js";
import { SessionStore } from "../../../src/session/store.js";
import { UsageTracker } from "../../../src/session/usage.js";
import { ToolRegistry } from "../../../src/tools/registry.js";
import { createTUIChatController } from "../../../src/tui/adapters/chat-controller.js";
import { TUIApp } from "../../../src/tui/app.js";
import { createShellStore } from "../../../src/tui/shell/store.js";
import type { LLMMessage } from "../../../src/types/provider.js";

const model = { provider: "ollama", model: "offline" };
const answer = (content: string) => ({ content, model: model.model });
let root: string;
let cwd: string;
let storePath: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "code-agent 四期 "));
  cwd = join(root, "登录 服务");
  storePath = join(root, "sessions");
  await mkdir(cwd);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function createHarness(
  chat: LLMProvider["chat"],
  toolRegistry: ToolRegistry,
  mode: "normal" | "plan" = "normal",
) {
  const emitter = new InteractionEventEmitter();
  const store = createShellStore({ emitter });
  const controller = createTUIChatController(
    { model, mode, sessions: { enabled: true, storePath } },
    {
      eventEmitter: emitter,
      provider: { name: "offline", chat },
      toolRegistry,
      agentDefinitions: [],
      configPath: join(root, "config.jsonc"),
      cwd,
    },
  );
  const dispose = async () => {
    await controller.dispose();
    store.dispose();
  };
  return { store, controller, dispose };
}

function writeRequest() {
  const calls = [{ id: "from-model", name: "mock_write", args: { path: "login.ts" } }];
  const chat = vi
    .fn<LLMProvider["chat"]>()
    .mockResolvedValueOnce({ ...answer(""), toolCalls: calls })
    .mockResolvedValueOnce(answer("done"));
  const registry = new ToolRegistry();
  const write = vi.fn(async () => ({ success: true }));
  registry.register({
    name: "mock_write",
    description: "Write to memory",
    requiresConfirm: true,
    parameters: { type: "object", properties: { path: { type: "string" } } },
    execute: write,
  });
  return { ...createHarness(chat, registry), write, chat };
}

describe("审批与计划执行", () => {
  it.each(["approve", "reject"])("B1 / R01 从 Ink 帧获取 ID 并用键盘 /%s", async (command) => {
    const { controller, store, dispose, write, chat } = writeRequest();
    const view = render(
      <TUIApp
        capabilities={{
          level: "full",
          isTTY: true,
          supportsAltScreen: false,
          supportsColor: false,
          reason: "test",
        }}
        shellStore={store}
        onExecuteCommand={(input) => controller.executeCommand(input)}
      />,
    );
    const frame = () => stripAnsi(view.lastFrame() ?? "");
    const submit = async (text: string) => {
      const count = () => frame().split(text).length;
      const previous = count();
      view.stdin.write(text);
      await vi.waitFor(() => expect(count()).toBeGreaterThan(previous));
      view.stdin.write("\r");
    };
    const submission = controller.submitTask("调整超时");
    try {
      await vi.waitFor(() => expect(store.getState().approvals.items).toHaveLength(1));
      expect(write).not.toHaveBeenCalled();
      await submit("/approvals");
      await vi.waitFor(() => {
        expect(store.getState().activeScene).toBe("approvals");
        expect(frame()).toContain("login.ts");
      });
      expect(frame()).toContain("mock_write");
      const id = frame().match(/\/approve\s+([a-zA-Z0-9_-]+)/u)?.[1];
      expect(id, frame()).toBe(store.getState().approvals.items[0].id);
      expect(id).not.toBe("from-model");
      await submit(`/${command} ${id}`);
      await vi.waitFor(() =>
        expect(store.getState().approvals.items[0].status).not.toBe("pending"),
      );
      const result = await submission;
      expect(result.status).toBe(command === "approve" ? "completed" : "blocked");
      await controller.executeCommand(`/approve ${id}`);
      expect(write).toHaveBeenCalledTimes(command === "approve" ? 1 : 0);
      expect(chat).toHaveBeenCalledTimes(command === "approve" ? 2 : 1);
    } finally {
      view.unmount();
      await dispose();
      await submission;
    }
  });

  it("B2 拒绝写入后立即阻断，不再请求模型或发布完成", async () => {
    const { controller, store, dispose, write, chat } = writeRequest();
    const submission = controller.submitTask("调整超时");
    try {
      await vi.waitFor(() => expect(store.getState().approvals.items).toHaveLength(1));
      await controller.executeCommand(`/reject ${store.getState().approvals.items[0].id}`);
      const result = await submission;
      expect(write).not.toHaveBeenCalled();
      expect.soft(chat).toHaveBeenCalledTimes(1);
      expect.soft(result.status).toBe("blocked");
      expect.soft(JSON.stringify(result)).toContain("USER_REJECTED");
      expect(store.getState().tasks.map((task) => task.status)).toEqual(["blocked"]);
    } finally {
      await dispose();
      await submission;
    }
  });

  it("B3 / R03 第二步 503 时保存计划，重建控制器只在明确继续后重试该步", async () => {
    const steps = ["定位超时判断", "调整重试条件", "验证兼容性"].map((title) => ({
      title,
      prompt: title,
    }));
    const chat = vi
      .fn<LLMProvider["chat"]>()
      .mockResolvedValueOnce(answer(JSON.stringify({ summary: "修复超时", steps })))
      .mockResolvedValueOnce(answer("已定位"))
      .mockRejectedValueOnce(new Error("HTTP 503"))
      .mockResolvedValueOnce(answer("调整完成"))
      .mockResolvedValueOnce(answer("兼容"));
    const first = createHarness(chat, new ToolRegistry(), "plan");
    const db = new SessionStore(storePath);
    let sessionId: string;
    try {
      const draft = await first.controller.submitTask("修复超时");
      const result = await first.controller.submitTask("确认");
      expect(chat).toHaveBeenCalledTimes(3);
      expect.soft(result.status).toBe("failed");
      expect.soft(JSON.stringify(result)).toContain("MODEL_ERROR");
      expect
        .soft(first.store.getState().tasks)
        .toMatchObject([{ id: draft.taskId, status: "failed" }]);
      const session = first.store.getState().currentSession;
      if (!session) throw new Error("会话丢失");
      sessionId = session.id;
      const saved = await db.loadSession(sessionId);
      expect(saved?.pendingPlan?.steps.map((step) => step.status)).toEqual([
        "done",
        "failed",
        "pending",
      ]);
      expect(saved?.pendingPlan).toMatchObject({ phase: "paused", cursor: 1 });
    } finally {
      await first.dispose();
    }
    const resumed = createHarness(chat, new ToolRegistry(), "plan");
    try {
      await resumed.controller.initialize({ startOptions: { resumeQuery: sessionId } });
      expect(chat).toHaveBeenCalledTimes(3);
      const result = await resumed.controller.submitTask("继续");
      expect(result.status).toBe("completed");
      const prompts = chat.mock.calls.slice(1).map(([params]) => params.messages.at(-1)?.content);
      expect(prompts).toEqual(
        [steps[0], steps[1], steps[1], steps[2]].map((s) => expect.stringContaining(s.prompt)),
      );
      expect((await db.loadSession(sessionId))?.pendingPlan).toBeFalsy();
    } finally {
      await resumed.dispose();
    }
  });
});

it("B5 / R06 首个工具取消时停止本批及下一轮，原始调用均收到唯一结果", async () => {
  const abort = new AbortController();
  const cancel = vi.fn(async () => {
    abort.abort();
    throw new DOMException("cancelled", "AbortError");
  });
  const sentinel = vi.fn(async () => ({ success: true }));
  const registry = new ToolRegistry();
  for (const [name, execute] of [
    ["cancel", cancel],
    ["sentinel", sentinel],
  ] as const) {
    registry.register({ name, description: name, parameters: { type: "object" }, execute });
  }
  const chat = vi
    .fn<LLMProvider["chat"]>()
    .mockResolvedValueOnce({
      ...answer(""),
      toolCalls: [
        { id: "a", name: "cancel", args: {} },
        { id: "b", name: "sentinel", args: {} },
      ],
    })
    .mockResolvedValueOnce(answer("done"));
  const messages: LLMMessage[] = [];
  const result = await new NormalModeHandler().run("中断", {
    provider: { name: "offline", chat },
    messages,
    config: { model },
    toolRegistry: registry,
    usageTracker: new UsageTracker(),
    timing: createTaskTiming(),
    abortSignal: abort.signal,
    skipConfirm: false,
    confirmToolCall: vi.fn(async () => true),
  });
  expect(cancel).toHaveBeenCalledTimes(1);
  expect.soft(sentinel).not.toHaveBeenCalled();
  expect.soft(chat).toHaveBeenCalledTimes(1);
  expect(result).toMatchObject({ outcome: { kind: "cancelled", code: "INTERRUPTED" } });
  expect(messages.filter((m) => m.role === "tool").map((m) => m.toolCallId)).toEqual(["a", "b"]);
});
