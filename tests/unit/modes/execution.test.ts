import { describe, expect, it, vi } from "vitest";
import { AutoModeHandler } from "../../../src/modes/auto.js";
import { EditModeHandler } from "../../../src/modes/edit.js";
import { NormalModeHandler } from "../../../src/modes/normal.js";
import { createTaskTiming } from "../../../src/session/execution.js";
import { UsageTracker } from "../../../src/session/usage.js";
import { ToolRegistry } from "../../../src/tools/registry.js";
import type { LLMMessage, LLMResponse } from "../../../src/types/provider.js";
import type { ToolDefinition } from "../../../src/types/tool.js";

function successfulRead(): ToolDefinition {
  return {
    name: "read_context",
    description: "read",
    parameters: { type: "object" },
    execute: vi.fn(async () => ({ success: true, data: "ok" })),
  };
}

function createContext(responses: LLMResponse[]) {
  const provider = {
    name: "mock-provider",
    chat: vi.fn(async () => {
      const response = responses.shift();
      if (!response) throw new Error("No mock response left");
      return response;
    }),
  };
  const messages: LLMMessage[] = [];
  const toolRegistry = new ToolRegistry();
  const usageTracker = new UsageTracker();
  const output = {
    onAssistantMessage: vi.fn(),
    onTokenUsage: vi.fn(),
    onToolResult: vi.fn(),
    onWarning: vi.fn(),
    onIteration: vi.fn(),
  };

  return {
    provider,
    context: {
      provider,
      toolRegistry,
      messages,
      config: { model: { provider: "deepseek", model: "test", apiKey: "sk-test" } },
      usageTracker,
      timing: createTaskTiming(),
      skipConfirm: false,
      confirmToolCall: vi.fn(async () => true),
      output,
    },
    messages,
    toolRegistry,
    usageTracker,
    output,
  };
}

describe("mode execution loop", () => {
  it("adds user and assistant messages and records usage", async () => {
    const { provider, context, messages, usageTracker, output } = createContext([
      {
        content: "hello",
        model: "test",
        usage: { promptTokens: 4, completionTokens: 2, totalTokens: 6 },
      },
    ]);

    const result = await new NormalModeHandler().run("hi", context);

    expect(result).toMatchObject({ iterations: 1, reachedLimit: false });
    expect(provider.chat).toHaveBeenCalledWith(
      expect.objectContaining({
        messages: [{ role: "user", content: "hi" }],
        tools: [],
      }),
    );
    expect(messages).toEqual([
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
    ]);
    expect(usageTracker.snapshot()).toMatchObject({ totalTokens: 6, calls: 1 });
    expect(output.onAssistantMessage).toHaveBeenCalledWith("hello");
    expect(output.onTokenUsage).toHaveBeenCalledWith({
      promptTokens: 4,
      completionTokens: 2,
      totalTokens: 6,
    });
  });

  it("passes the active abort signal down to provider calls", async () => {
    const { provider, context } = createContext([
      {
        content: "hello",
        model: "test",
      },
    ]);
    const abortController = new AbortController();
    context.abortSignal = abortController.signal;

    await new NormalModeHandler().run("hi", context);

    expect(provider.chat).toHaveBeenCalledWith(
      expect.objectContaining({
        signal: abortController.signal,
      }),
    );
  });

  it("notifies message persistence hooks whenever the transcript changes", async () => {
    const onMessagesChanged = vi.fn();
    const { context } = createContext([
      {
        content: "",
        model: "test",
        toolCalls: [{ id: "call-1", name: "read_context", args: {} }],
      },
      { content: "done", model: "test" },
    ]);
    context.onMessagesChanged = onMessagesChanged;
    context.toolRegistry.register(successfulRead());

    await new NormalModeHandler().run("use a tool", context);

    expect(onMessagesChanged).toHaveBeenCalledTimes(4);
    expect(onMessagesChanged.mock.calls[0][0]).toEqual([{ role: "user", content: "use a tool" }]);
    expect(onMessagesChanged.mock.calls.at(-1)?.[0]).toMatchObject([
      { role: "user", content: "use a tool" },
      { role: "assistant", content: null },
      { role: "tool", toolCallId: "call-1" },
      { role: "assistant", content: "done" },
    ]);
  });

  it("executes tool calls and sends tool results back through messages", async () => {
    const tool: ToolDefinition = {
      name: "read_context",
      description: "Read context",
      parameters: { type: "object", properties: {} },
      execute: vi.fn(async () => ({ success: true, data: "tool data" })),
    };
    const { provider, context, messages, toolRegistry } = createContext([
      {
        content: "",
        model: "test",
        toolCalls: [{ id: "call-1", name: "read_context", args: { path: "README.md" } }],
      },
      { content: "done", model: "test" },
    ]);
    toolRegistry.register(tool);

    const result = await new NormalModeHandler().run("use a tool", context);

    expect(result).toMatchObject({ iterations: 2, reachedLimit: false });
    expect(tool.execute).toHaveBeenCalledWith(
      { path: "README.md" },
      expect.objectContaining({
        callId: expect.stringMatching(/\/main\/1\/0$/),
        signal: expect.any(AbortSignal),
      }),
    );
    expect(messages).toMatchObject([
      { role: "user", content: "use a tool" },
      { role: "assistant", content: null },
      { role: "tool", toolCallId: "call-1" },
      { role: "assistant", content: "done" },
    ]);
    expect(JSON.parse(String(messages[2].content))).toEqual({
      success: true,
      data: "tool data",
    });
    expect(provider.chat).toHaveBeenCalledTimes(2);
  });

  it("preserves assistant content on tool-call messages", async () => {
    const tool: ToolDefinition = {
      name: "read_context",
      description: "Read context",
      parameters: { type: "object", properties: {} },
      execute: vi.fn(async () => ({ success: true, data: "tool data" })),
    };
    const { context, messages, toolRegistry } = createContext([
      {
        content: "I'll inspect that",
        model: "test",
        toolCalls: [{ id: "call-1", name: "read_context", args: { path: "README.md" } }],
      },
      { content: "done", model: "test" },
    ]);
    toolRegistry.register(tool);

    await new NormalModeHandler().run("use a tool", context);

    expect(messages[1]).toMatchObject({
      role: "assistant",
      content: "I'll inspect that",
    });
  });

  it("拒绝工具后立即阻止下一轮并记录本地调用和协议 ID", async () => {
    const tool: ToolDefinition = {
      name: "write_file",
      description: "Write a file",
      parameters: { type: "object", properties: {} },
      requiresConfirm: true,
      execute: vi.fn(async () => ({ success: true })),
    };
    const { context, messages, output, toolRegistry } = createContext([
      {
        content: "",
        model: "test",
        toolCalls: [{ id: "call-1", name: "write_file", args: { path: "README.md" } }],
      },
      { content: "done", model: "test" },
    ]);
    const confirmToolCall = vi.fn(async () => false);
    context.confirmToolCall = confirmToolCall;
    toolRegistry.register(tool);

    const result = await new NormalModeHandler().run("write a file", context);

    expect(result).toMatchObject({
      iterations: 1,
      outcome: { kind: "blocked", code: "USER_REJECTED" },
    });
    expect(context.provider.chat).toHaveBeenCalledTimes(1);
    const localCall = {
      id: expect.stringMatching(/\/main\/1\/0$/),
      name: "write_file",
      args: { path: "README.md" },
    };
    expect(confirmToolCall).toHaveBeenCalledWith(localCall, expect.stringContaining("write_file"));
    expect(tool.execute).not.toHaveBeenCalled();
    expect(messages[2]).toMatchObject({ role: "tool", toolCallId: "call-1" });
    const rejection = {
      success: false,
      code: "USER_REJECTED",
      status: "denied",
      error: expect.any(String),
    };
    expect(JSON.parse(String(messages[2].content))).toMatchObject(rejection);
    expect(output.onToolResult).toHaveBeenCalledWith(
      localCall,
      expect.objectContaining(rejection),
      0,
    );
  });

  it("legacy skipConfirm cannot bypass a required approval", async () => {
    const tool: ToolDefinition = {
      name: "write_file",
      description: "Write a file",
      parameters: { type: "object", properties: {} },
      requiresConfirm: true,
      execute: vi.fn(async () => ({ success: true, data: "wrote file" })),
    };
    const { context, messages, toolRegistry } = createContext([
      {
        content: "",
        model: "test",
        toolCalls: [{ id: "call-1", name: "write_file", args: { path: "README.md" } }],
      },
      { content: "done", model: "test" },
    ]);
    const confirmToolCall = vi.fn(async () => false);
    context.confirmToolCall = confirmToolCall;
    context.skipConfirm = true;
    toolRegistry.register(tool);

    await new NormalModeHandler().run("write a file", context);

    expect(confirmToolCall).toHaveBeenCalledTimes(1);
    expect(tool.execute).not.toHaveBeenCalled();
    expect(JSON.parse(String(messages[2].content))).toMatchObject({
      success: false,
      code: "USER_REJECTED",
    });
  });

  it("turns thrown tool errors into tool result messages", async () => {
    const tool: ToolDefinition = {
      name: "read_context",
      description: "Read context",
      parameters: { type: "object", properties: {} },
      execute: vi.fn(async () => {
        throw new Error("disk unavailable");
      }),
    };
    const { context, messages, output, toolRegistry } = createContext([
      {
        content: "",
        model: "test",
        toolCalls: [{ id: "call-1", name: "read_context", args: { path: "README.md" } }],
      },
      { content: "done", model: "test" },
    ]);
    toolRegistry.register(tool);

    const result = await new NormalModeHandler().run("read a file", context);
    expect(result.outcome).toMatchObject({ kind: "failed", code: "TOOL_ERROR" });
    expect(context.provider.chat).toHaveBeenCalledTimes(1);
    const failure = {
      success: false,
      error: "disk unavailable",
      code: "TOOL_ERROR",
      status: "failed",
    };
    expect(JSON.parse(String(messages[2].content))).toMatchObject(failure);
    expect(output.onToolResult).toHaveBeenCalledWith(
      {
        id: expect.stringMatching(/\/main\/1\/0$/),
        name: "read_context",
        args: { path: "README.md" },
      },
      expect.objectContaining(failure),
      expect.any(Number),
    );
  });

  it("stops normal mode at its iteration cap and reports a warning", async () => {
    const responses = Array.from({ length: 10 }, (_, index) => ({
      content: "",
      model: "test",
      toolCalls: [{ id: `call-${index}`, name: "read_context", args: {} }],
    }));
    const { context, output } = createContext(responses);
    context.toolRegistry.register(successfulRead());

    const result = await new NormalModeHandler().run("keep going", context);

    expect(result).toMatchObject({
      iterations: 10,
      reachedLimit: true,
      outcome: { kind: "incomplete", code: "ITERATION_LIMIT" },
    });
    expect(output.onWarning).toHaveBeenCalledWith(
      "Reached max execution steps; the task may be incomplete.",
    );
  });

  it("stops auto mode at its iteration cap and reports a warning", async () => {
    const responses = Array.from({ length: 25 }, (_, index) => ({
      content: "",
      model: "test",
      toolCalls: [{ id: `call-${index}`, name: "read_context", args: {} }],
    }));
    const { context, output } = createContext(responses);
    context.toolRegistry.register(successfulRead());

    const result = await new AutoModeHandler().run("keep going", context);

    expect(result).toMatchObject({
      iterations: 25,
      reachedLimit: true,
      outcome: { kind: "incomplete", code: "ITERATION_LIMIT" },
    });
    expect(output.onWarning).toHaveBeenCalledWith(
      "Reached max execution steps; the task may be incomplete.",
    );
  });

  it("limits edit mode to file and search tools", async () => {
    const safeTool: ToolDefinition = {
      name: "edit_file",
      description: "Edit a file",
      parameters: { type: "object", properties: {} },
      execute: vi.fn(async () => ({ success: true, data: "edited" })),
    };
    const unsafeTool: ToolDefinition = {
      name: "run_terminal",
      description: "Run a command",
      parameters: { type: "object", properties: {} },
      execute: vi.fn(async () => ({ success: true, data: "ran" })),
    };
    const { provider, context, messages, toolRegistry } = createContext([
      {
        content: "",
        model: "test",
        toolCalls: [{ id: "call-1", name: "run_terminal", args: { command: "npm test" } }],
      },
      { content: "done", model: "test" },
    ]);
    toolRegistry.register(safeTool);
    toolRegistry.register(unsafeTool);

    await new EditModeHandler().run("change code only", context);

    expect(provider.chat).toHaveBeenCalledWith(
      expect.objectContaining({
        tools: [expect.objectContaining({ name: "edit_file" })],
      }),
    );
    expect(provider.chat.mock.calls[0][0].tools).not.toContain(
      expect.objectContaining({ name: "run_terminal" }),
    );
    expect(unsafeTool.execute).not.toHaveBeenCalled();
    expect(JSON.parse(String(messages[2].content))).toMatchObject({
      success: false,
      status: "denied",
      code: "POLICY_DENIED",
      error: "Unknown tool: run_terminal",
    });
  });

  it("Edit 不向模型展示 MCP，直接提交也在执行前被拒绝", async () => {
    const mcpTool: ToolDefinition = {
      name: "mcp_github_create_issue",
      description: "Create an issue",
      parameters: { type: "object", properties: {} },
      requiresConfirm: true,
      execute: vi.fn(async () => ({ success: true, data: "created" })),
    };
    const terminalTool: ToolDefinition = {
      name: "run_terminal",
      description: "Run a command",
      parameters: { type: "object", properties: {} },
      execute: vi.fn(async () => ({ success: true, data: "ran" })),
    };
    const { provider, context, toolRegistry } = createContext([
      { model: "test", content: "", toolCalls: [{ id: "mcp", name: mcpTool.name, args: {} }] },
      { content: "done", model: "test" },
    ]);
    toolRegistry.register(mcpTool);
    toolRegistry.register(terminalTool);

    const result = await new EditModeHandler().run("use mcp", context);
    expect(result.outcome).toMatchObject({ kind: "blocked", code: "POLICY_DENIED" });
    expect(mcpTool.execute).not.toHaveBeenCalled();
    expect(context.confirmToolCall).not.toHaveBeenCalled();
    expect(provider.chat).toHaveBeenCalledTimes(1);

    const exposedTools = provider.chat.mock.calls[0][0].tools ?? [];
    expect(exposedTools).toEqual([]);
  });

  it("未知工具阻断整批后续调度并补齐工具结果", async () => {
    const { context, messages, provider } = createContext([
      {
        model: "test",
        content: "",
        toolCalls: [
          { id: "first", name: "unknown", args: {} },
          { id: "second", name: "read_context", args: {} },
        ],
      },
      { model: "test", content: "done" },
    ]);
    const sentinel = successfulRead();
    context.toolRegistry.register(sentinel);
    const result = await new NormalModeHandler().run("inspect", context);
    expect(result.outcome).toMatchObject({ kind: "blocked", code: "POLICY_DENIED" });
    expect(sentinel.execute).not.toHaveBeenCalled();
    expect(provider.chat).toHaveBeenCalledTimes(1);
    expect(
      messages.slice(2).map((m) => [m.toolCallId, JSON.parse(String(m.content)).status]),
    ).toEqual([
      ["first", "denied"],
      ["second", "skipped"],
    ]);
  });

  it("同批调用 ID 重复时整个批次零执行", async () => {
    const call = { id: "duplicate", name: "read_context", args: {} };
    const { context, messages } = createContext([
      { model: "test", content: "", toolCalls: [call, call] },
    ]);
    const sentinel = successfulRead();
    context.toolRegistry.register(sentinel);
    const result = await new NormalModeHandler().run("inspect", context);
    expect(result.outcome).toMatchObject({ kind: "failed", code: "INVALID_RESPONSE" });
    expect(sentinel.execute).not.toHaveBeenCalled();
    expect(messages).toHaveLength(1);
  });

  it("中断后不执行同批哨兵、不调下一轮且完整配对", async () => {
    const controller = new AbortController();
    const { context, messages, provider } = createContext([
      {
        model: "test",
        content: "",
        toolCalls: [
          { id: "abort", name: "abort_tool", args: {} },
          { id: "sentinel", name: "read_context", args: {} },
        ],
      },
      { model: "test", content: "done" },
    ]);
    context.abortSignal = controller.signal;
    const sentinel = successfulRead();
    context.toolRegistry.registerMany([
      sentinel,
      {
        ...successfulRead(),
        name: "abort_tool",
        execute: async () => {
          controller.abort();
          throw new DOMException("aborted", "AbortError");
        },
      },
    ]);
    const result = await new NormalModeHandler().run("cancel", context);
    expect(result.outcome).toMatchObject({ kind: "cancelled", code: "INTERRUPTED" });
    expect(sentinel.execute).not.toHaveBeenCalled();
    expect(provider.chat).toHaveBeenCalledTimes(1);
    expect(
      messages.slice(2).map((m) => [m.toolCallId, JSON.parse(String(m.content)).status]),
    ).toEqual([
      ["abort", "cancelled"],
      ["sentinel", "skipped"],
    ]);
  });

  it("prefers context.systemPrompt over config.systemPrompt", async () => {
    const { provider, context } = createContext([{ content: "ok", model: "test" }]);
    context.config.systemPrompt = "from config";
    context.systemPrompt = "from agent";

    await new NormalModeHandler().run("hi", context);

    expect(provider.chat).toHaveBeenCalledWith(
      expect.objectContaining({ systemPrompt: "from agent" }),
    );
  });

  it("falls back to config.systemPrompt when context.systemPrompt is absent", async () => {
    const { provider, context } = createContext([{ content: "ok", model: "test" }]);
    context.config.systemPrompt = "from config";

    await new NormalModeHandler().run("hi", context);

    expect(provider.chat).toHaveBeenCalledWith(
      expect.objectContaining({ systemPrompt: "from config" }),
    );
  });
});
