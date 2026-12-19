import { render } from "ink-testing-library";
import { Text } from "ink";
import { Marked } from "marked";
import React from "react";
import stripAnsi from "strip-ansi";
import { describe, expect, it } from "vitest";

/**
 * 这两个断言是 Markdown 渲染设计方案的地基，一旦不成立整套架构要重做，
 * 所以单独立一个探针测试盯住它们，而不是等集成后从症状反推。
 */

const BOLD_ON = "\x1b[1m";
const RESET = "\x1b[0m";

describe("Ink ANSI passthrough", () => {
  it("keeps ANSI escape sequences inside <Text> instead of escaping them", () => {
    const result = render(React.createElement(Text, null, `${BOLD_ON}bold${RESET}`));

    const frame = result.lastFrame() ?? "";
    expect(frame).toContain(BOLD_ON);
    // Ink 会把通用 reset 规范化为关闭粗体。
    expect(frame.includes(RESET) || frame.includes("\x1b[22m")).toBe(true);
    expect(stripAnsi(frame)).toContain("bold");
    result.unmount();
  });
});

describe("marked del tokenizer disabling", () => {
  it("keeps tildes literal when the del tokenizer returns undefined", () => {
    // 独立实例：marked.use() 是全局副作用，用共享单例会污染其他测试
    const instance = new Marked();
    instance.use({
      tokenizer: {
        // 返回 false 会 fallback 到内置删除线解析，只有 undefined 才真正阻断
        del() {
          return undefined;
        },
      },
    });

    const tokens = instance.lexer("~~struck~~");
    const flattened = JSON.stringify(tokens);

    expect(flattened).not.toContain('"type":"del"');
  });

  it("still produces del tokens without the override, proving the probe is meaningful", () => {
    const tokens = new Marked().lexer("~~struck~~");

    expect(JSON.stringify(tokens)).toContain('"type":"del"');
  });
});
