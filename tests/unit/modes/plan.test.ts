import { describe, expect, it, vi } from "vitest";
import { coordinateRun, newRun } from "../../../src/core/run.js";
import { PlanModeHandler, executeApprovedPlan } from "../../../src/modes/plan.js";
import { createTaskTiming } from "../../../src/session/execution.js";
import { UsageTracker } from "../../../src/session/usage.js";
import { ToolRegistry } from "../../../src/tools/registry.js";
import type { PlanState } from "../../../src/types/plan.js";
import type { LLMMessage, LLMResponse } from "../../../src/types/provider.js";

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
    onPlanState: vi.fn(),
  };

  return {
    provider,
    messages,
    context: {
      provider,
      toolRegistry,
      messages,
      config: { model: { provider: "deepseek", model: "test", apiKey: "sk-test" } },
      usageTracker,
      timing: createTaskTiming(),
      abortSignal: new AbortController().signal,
      skipConfirm: false,
      confirmToolCall: vi.fn(async () => true),
      output,
    },
    output,
  };
}

describe("PlanModeHandler", () => {
  it("creates a structured plan and returns it to the caller", async () => {
    const { context, messages, output, provider } = createContext([
      {
        content: JSON.stringify({
          summary: "为任务生成 2 个可执行步骤",
          steps: [
            { title: "分析代码结构", prompt: "读取并分析项目结构" },
            { title: "实现认证模块", prompt: "创建并修改认证相关文件" },
          ],
        }),
        model: "test",
        usage: { promptTokens: 10, completionTokens: 20, totalTokens: 30 },
      },
    ]);

    const result = await new PlanModeHandler().run("给项目添加 JWT 认证", context);

    expect(provider.chat).toHaveBeenCalledTimes(1);
    expect(messages).toMatchObject([
      { role: "user", content: "给项目添加 JWT 认证" },
      { role: "assistant" },
    ]);
    expect(result.planState).toMatchObject({
      originalTask: "给项目添加 JWT 认证",
      summary: "为任务生成 2 个可执行步骤",
      steps: [
        { title: "分析代码结构", status: "pending" },
        { title: "实现认证模块", status: "pending" },
      ],
    });
    expect(output.onAssistantMessage).toHaveBeenCalledWith(expect.stringContaining("[PLAN]"));
    expect(output.onTokenUsage).toHaveBeenCalledWith({
      promptTokens: 10,
      completionTokens: 20,
      totalTokens: 30,
    });
  });

  it("notifies persistence hooks for plan messages and plan state changes", async () => {
    const { context } = createContext([
      {
        content: JSON.stringify({
          summary: "Plan summary",
          steps: [{ title: "Inspect auth", prompt: "inspect auth flow" }],
        }),
        model: "test",
      },
      { content: "Step completed", model: "test" },
    ]);
    const onMessagesChanged = vi.fn();
    const onPlanStateChanged = vi.fn();
    context.onMessagesChanged = onMessagesChanged;
    context.onPlanStateChanged = onPlanStateChanged;

    const result = await new PlanModeHandler().run("add jwt auth", context);
    if (!result.planState) throw new Error("未生成计划");
    await executeApprovedPlan(result.planState, context, 10);

    expect(onMessagesChanged).toHaveBeenCalled();
    expect(onPlanStateChanged).toHaveBeenCalledWith(result.planState);
    expect(onPlanStateChanged.mock.calls.at(-1)?.[0]).toBeUndefined();
  });

  it("accepts jsonc-style plan output wrapped in prose", async () => {
    const { context, output } = createContext([
      {
        content: [
          "Here is the plan:",
          "```json",
          "{",
          '  "summary": "Analyze the startup flow",',
          '  "steps": [',
          '    { "title": "Inspect package metadata", "prompt": "Read package.json and identify the startup scripts." },',
          '    { "title": "Trace the CLI entry", "prompt": "Read src/index.ts and summarize how the CLI program boots." },',
          "  ],",
          "}",
          "```",
        ].join("\n"),
        model: "test",
      },
    ]);

    const result = await new PlanModeHandler().run(
      "Analyze the startup flow without editing files",
      context,
    );

    expect(result.planState).toMatchObject({
      summary: "Analyze the startup flow",
      steps: [
        {
          title: "Inspect package metadata",
          prompt: "Read package.json and identify the startup scripts.",
          status: "pending",
        },
        {
          title: "Trace the CLI entry",
          prompt: "Read src/index.ts and summarize how the CLI program boots.",
          status: "pending",
        },
      ],
    });
    expect(output.onAssistantMessage).toHaveBeenCalledWith(expect.stringContaining("[PLAN]"));
    expect(output.onPlanState).not.toHaveBeenCalled();
  });

  it("falls back to numbered natural-language steps when the model does not return JSON", async () => {
    const { context, output } = createContext([
      {
        content: [
          "Plan: analyze the startup chain step by step.",
          "1. Check package.json to confirm the executable entry and scripts.",
          "2. Read src/index.ts to see how the CLI is created and parsed.",
          "3. Trace src/cli/commands.ts and src/cli/chat.ts to explain the interactive startup path.",
        ].join("\n"),
        model: "test",
      },
    ]);

    const result = await new PlanModeHandler().run(
      "Analyze the startup flow without editing files",
      context,
    );

    expect(result.planState).toMatchObject({
      summary: "analyze the startup chain step by step.",
      steps: [
        {
          title: "Check package.json to confirm the executable entry and scripts",
          prompt: "Check package.json to confirm the executable entry and scripts.",
          status: "pending",
        },
        {
          title: "Read src/index.ts to see how the CLI is created and parsed",
          prompt: "Read src/index.ts to see how the CLI is created and parsed.",
          status: "pending",
        },
        {
          title:
            "Trace src/cli/commands.ts and src/cli/chat.ts to explain the interactive startup path",
          prompt:
            "Trace src/cli/commands.ts and src/cli/chat.ts to explain the interactive startup path.",
          status: "pending",
        },
      ],
    });
    expect(output.onPlanState).not.toHaveBeenCalled();
  });

  it("executes approved plan steps sequentially and marks them as done", async () => {
    const { context, output } = createContext([
      { content: "已分析项目结构", model: "test" },
      { content: "已完成认证模块实现", model: "test" },
    ]);
    const planState: PlanState = {
      originalTask: "给项目添加 JWT 认证",
      summary: "为任务生成 2 个可执行步骤",
      steps: [
        { title: "分析代码结构", prompt: "读取并分析项目结构", status: "pending" },
        { title: "实现认证模块", prompt: "创建并修改认证相关文件", status: "pending" },
      ],
    };

    const result = await executeApprovedPlan(planState, context, 10);

    expect(result.reachedLimit).toBe(false);
    expect(result.assistantContent).toContain("Plan completed");
    expect(planState.steps).toMatchObject([
      { title: "分析代码结构", status: "done" },
      { title: "实现认证模块", status: "done" },
    ]);
    expect(output.onPlanState).toHaveBeenCalled();
    expect(output.onAssistantMessage).toHaveBeenCalledWith(
      expect.stringContaining("Plan completed"),
    );
  });
});

it("续跑只跳过同一步中已核对的动作，即使模型更换参数顺序和调用 ID", async () => {
  const response = {
    content: "",
    model: "test",
    toolCalls: [{ name: "edit_file", id: "first", args: { path: "a", content: "v" } }],
  };
  const { context, provider } = createContext([response]);
  const execute = vi.fn(async () => ({ success: true, changeId: "C1" }));
  context.toolRegistry.register({
    name: "edit_file",
    description: "编辑",
    requiresConfirm: true,
    parameters: { type: "object", properties: {} },
    execute,
  });
  const plan: PlanState = {
    originalTask: "修改",
    summary: "修改",
    steps: [{ title: "修改", prompt: "修改", status: "pending" }],
  };
  const first = await executeApprovedPlan(plan, { ...context, run: newRun() }, 5);
  expect(first.outcome.kind).toBe("failed");
  expect(plan.steps[0].attempts?.[0].actions?.[0].changeId).toBe("C1");
  provider.chat
    .mockResolvedValueOnce({
      ...response,
      toolCalls: [{ name: "edit_file", id: "again", args: { content: "v", path: "a" } }],
    })
    .mockResolvedValueOnce({ model: "test", content: "已检查" });
  const checkApplied = vi.fn();
  const resumed = await executeApprovedPlan(
    plan,
    { ...context, changes: () => ({ checkApplied }), run: newRun() },
    5,
  );
  expect(checkApplied).toHaveBeenCalledWith(["C1"]);
  expect(resumed.outcome.kind).toBe("completed");
  expect(execute).toHaveBeenCalledTimes(1);
  expect(context.confirmToolCall).toHaveBeenCalledTimes(1);
});

it("模型忽略取消并且迟到时不再更新计划或消息", async () => {
  const { context, provider } = createContext([]);
  const abort = new AbortController();
  let release!: (response: LLMResponse) => void;
  provider.chat.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve;
        abort.abort();
      }),
  );
  const result = await coordinateRun("规划", new PlanModeHandler(), {
    ...context,
    abortSignal: abort.signal,
  });
  expect(result.outcome.kind).toBe("cancelled");
  release({ content: "1. 旧任务", model: "test" });
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(context.messages).toHaveLength(1);
  expect(context.output.onAssistantMessage).not.toHaveBeenCalled();
});

it("清理失败后保留已完成步骤，不显示完成，明确继续只重试收尾", async () => {
  const { context, provider, output } = createContext([{ model: "test", content: "已核对" }]);
  const plan: PlanState = {
    originalTask: "检查",
    summary: "检查",
    steps: [{ title: "读", prompt: "核对", status: "pending" }],
  };
  const changes = vi.fn();
  const result = await coordinateRun(
    "Y",
    new PlanModeHandler(),
    {
      ...context,
      onPlanStateChanged: changes,
      cleanup: async () => {
        throw new Error("清理失败");
      },
    },
    plan,
  );
  expect(result.outcome).toMatchObject({ code: "CLEANUP_ERROR" });
  expect(changes).not.toHaveBeenCalledWith(undefined);
  expect(output.onAssistantMessage).not.toHaveBeenCalledWith(
    expect.stringContaining("Plan completed"),
  );
  expect(plan.phase).toBe("verification");
  const resumed = await coordinateRun(
    "继续",
    new PlanModeHandler(),
    { ...context, onPlanStateChanged: changes },
    plan,
  );
  expect(resumed.outcome.kind).toBe("completed");
  expect(provider.chat).toHaveBeenCalledTimes(1);
  expect(changes).toHaveBeenCalledWith(undefined);
  expect(output.onAssistantMessage).toHaveBeenCalledWith(expect.stringContaining("Plan completed"));
});
