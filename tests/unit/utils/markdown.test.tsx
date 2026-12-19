import { render } from "ink-testing-library";
import { Marked } from "marked";
import stripAnsi from "strip-ansi";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatScene } from "../../../src/tui/scenes/chat.js";
import { renderMarkdown } from "../../../src/utils/markdown.js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("助手正文的 Markdown", () => {
  it("纯文本保留空行且不调用词法器", () => {
    const lexer = vi.spyOn(Marked.prototype, "lexer");
    const text = "约 ~100 个字符\n\n普通文本\n";
    expect(renderMarkdown(text)).toBe(text);
    expect(lexer).not.toHaveBeenCalled();
  });

  it("独立词法器只解析一次，彩色与无色共用 token", () => {
    const lexer = vi.spyOn(Marked.prototype, "lexer");
    vi.stubEnv("NO_COLOR", undefined);
    vi.stubEnv("FORCE_COLOR", undefined);
    const text = "# 标题\n\n调用 `login()`";
    const colored = renderMarkdown(text);
    expect(colored).toContain("\x1b[1m");
    expect(colored).toContain("\x1b[36m");
    expect(stripAnsi(colored)).toBe("标题\n\n调用 login()");
    expect(renderMarkdown(text, { color: false })).toBe("标题\n\n调用 `login()`");
    expect(lexer).toHaveBeenCalledTimes(1);
  });

  it("保留数字起始项和嵌套列表", () => {
    expect(renderMarkdown("- 甲\n  - 乙\n\n3. 丙\n4. 丁")).toBe("• 甲\n  • 乙\n\n3. 丙\n4. 丁");
  });

  it("围栏保留语言和缩进，代码中的标题不转样式", () => {
    const text = "```sh\n# 脚本\n  echo 42\n```";
    expect(stripAnsi(renderMarkdown(text))).toBe(text);
  });

  it("NO_COLOR 不生成样式，清除外来控制字符和 OSC", () => {
    vi.stubEnv("NO_COLOR", "1");
    const text = "# \x1b]0;不可信标题\x07结果\x1b[31m红色\x1b[0m";
    expect(renderMarkdown(text)).toBe("结果红色");
  });

  it("解析错误回退到已清理的原文", () => {
    vi.spyOn(Marked.prototype, "lexer").mockImplementationOnce(() => {
      throw new Error("故障注入");
    });
    expect(renderMarkdown("# \x1b[32m回退\x1b[0m")).toBe("# 回退");
  });

  it("仅格式化助手消息，用户和工具错误按字面展示", () => {
    const view = render(
      <ChatScene
        chat={{
          messages: [
            {
              id: "1",
              role: "user",
              text: "# 用户",
              createdAt: "1",
              message: { role: "user", content: "# 用户" },
            },
            {
              id: "2",
              role: "assistant",
              text: "# 助手",
              createdAt: "2",
              message: { role: "assistant", content: "# 助手" },
            },
          ],
          tools: [
            {
              id: "3",
              name: "run_terminal",
              status: "failed",
              startedAt: "3",
              requiresApproval: true,
              toolCall: { id: "3", name: "run_terminal", args: { command: "echo `x`" } },
              result: { success: false, error: "# 错误" },
            },
          ],
        }}
      />,
    );
    const frame = stripAnsi(view.lastFrame() ?? "");
    view.unmount();
    expect(frame).toContain("# 用户");
    expect(frame).toContain("助手");
    expect(frame).not.toContain("# 助手");
    expect(frame).toContain("echo `x`");
    expect(frame).toContain("# 错误");
  });
});
