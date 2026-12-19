import { Box } from "ink";
import { render } from "ink-testing-library";
import stripAnsi from "strip-ansi";
import { describe, expect, it, vi } from "vitest";
import { type ApprovalRiskLevel, createInteractionEvent } from "../../../src/interaction/events.js";
import { TUIApp } from "../../../src/tui/app.js";
import { ApprovalsScene } from "../../../src/tui/scenes/approvals.js";
import { createShellStore } from "../../../src/tui/shell/store.js";

const capabilities = {
  isTTY: true,
  supportsAltScreen: false,
  supportsColor: false,
  level: "compatible" as const,
  reason: "test",
};

function request(id: string, risk: ApprovalRiskLevel, diff = "") {
  return createInteractionEvent("approval.requested", {
    request: {
      id,
      title: "编辑登录文件",
      risk,
      workingDirectory: "D:/临时 工程",
      toolCall: { id: "provider-id", name: "edit_file", args: { path: "login.ts" } },
      diff,
      summary: "匹配 1 处",
    },
  });
}

describe("审批中心", () => {
  it.each(["Y\r\n/approve A123456\n", "\x1b[200~Y\x1b[201~"])(
    "R17 粘贴只进入草稿",
    async (input) => {
      const store = createShellStore({ initialState: { activeScene: "approvals" } });
      store.render(request("A123456", "medium"));
      const execute = vi.fn(async () => ({ handled: true }));
      const submit = vi.fn();
      const onInterrupt = vi.fn();
      const view = render(
        <TUIApp
          capabilities={capabilities}
          shellStore={store}
          onExecuteCommand={execute}
          onSubmitTask={submit}
          onInterrupt={onInterrupt}
        />,
      );
      try {
        view.stdin.write(input);
        await vi.waitFor(() => expect(view.lastFrame()).toContain("❯ Y"));
        expect(execute).not.toHaveBeenCalled();
        expect(submit).not.toHaveBeenCalled();
        view.stdin.write("\x03");
        expect(onInterrupt).toHaveBeenCalledTimes(1);
        view.stdin.write("\x1b");
        await vi.waitFor(() => expect(view.lastFrame()).not.toContain("❯ Y"));
        expect(store.getState().activeScene).toBe("approvals");
      } finally {
        view.unmount();
        store.dispose();
      }
    },
  );
  it("R02 输入过程中审批已替换时，短命令不能作用于新 ID", async () => {
    const store = createShellStore();
    store.render(request("A123456", "medium"));
    const execute = vi.fn(async () => ({ handled: true }));
    const view = render(
      <TUIApp capabilities={capabilities} shellStore={store} onExecuteCommand={execute} />,
    );
    try {
      view.stdin.write("/approve");
      store.render(
        createInteractionEvent("approval.resolved", {
          requestId: "A123456",
          resolution: "rejected",
        }),
      );
      store.render(request("B123456", "medium"));
      await vi.waitFor(() => expect(view.lastFrame()).toContain("B123456"));
      view.stdin.write("\r");
      await vi.waitFor(() => expect(view.lastFrame()).toContain("请指定审批 ID B123456"));
      expect(execute).not.toHaveBeenCalled();
    } finally {
      view.unmount();
      store.dispose();
    }
  });
  it("R02 排序后选择第二条，保持当前 ID，旧项结算后的 Y 不得批准其他项", async () => {
    const store = createShellStore({ initialState: { activeScene: "approvals" } });
    store.render(request("A123456", "low"));
    store.render(request("B123456", "medium"));
    const execute = vi.fn(async () => ({ handled: true }));
    const view = render(
      <TUIApp capabilities={capabilities} shellStore={store} onExecuteCommand={execute} />,
    );
    try {
      await vi.waitFor(() => expect(view.lastFrame()).toContain("/approve B123456"));
      view.stdin.write("\x1b[B");
      await vi.waitFor(() => expect(view.lastFrame()).toContain("/approve A123456"));
      store.render(request("C123456", "high"));
      await vi.waitFor(() => expect(view.lastFrame()).toContain("C123456"));
      expect(view.lastFrame()).toContain("/approve A123456");
      view.stdin.write("Y");
      expect(execute).toHaveBeenCalledWith("/approve A123456");
      store.render(
        createInteractionEvent("approval.resolved", {
          requestId: "A123456",
          resolution: "approved_once",
        }),
      );
      await vi.waitFor(() => expect(view.lastFrame()).toContain("重新选择"));
      view.stdin.write("Y");
      expect(execute).toHaveBeenCalledTimes(1);
      view.stdin.write("\x1b[A");
      await vi.waitFor(() => expect(view.lastFrame()).toContain("/reject C123456"));
      view.stdin.write("n");
      expect(execute).toHaveBeenLastCalledWith("/reject C123456");
    } finally {
      view.unmount();
      store.dispose();
    }
  });

  it("R17 40 列仍保留完整提示和 ID，差异不执行控制码或 Markdown", () => {
    const store = createShellStore();
    store.render(request("A123456", "medium", "\x1b[31m- # 标题\x1b[0m\n+ **文本**"));
    const view = render(
      <Box width={40}>
        <ApprovalsScene approvals={store.getState().approvals} columns={40} />
      </Box>,
    );
    const text = view.lastFrame() ?? "";
    expect(stripAnsi(text)).toContain("/approve A123456 批准一次");
    expect(stripAnsi(text)).toContain("/reject A123456 拒绝");
    expect(text).toContain("- # 标题");
    expect(text).toContain("+ **文本**");
    expect(text).not.toContain("\x1b[31m");
    view.unmount();
    store.dispose();
  });

  it("长差异可以翻页，每页都保留原审批 ID", async () => {
    const store = createShellStore({ initialState: { activeScene: "approvals" } });
    store.render(request("A123456", "medium", `${"旧内容\n".repeat(8)}新内容`));
    const view = render(<TUIApp capabilities={capabilities} shellStore={store} />);
    expect(view.lastFrame()).toContain("翻页 1/2");
    expect(view.lastFrame()).not.toContain("新内容");
    view.stdin.write("\x1b[C");
    await vi.waitFor(() => expect(view.lastFrame()).toContain("新内容"));
    expect(view.lastFrame()).toContain("/approve A123456");
    view.unmount();
    store.dispose();
  });
});
