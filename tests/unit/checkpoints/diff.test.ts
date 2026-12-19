import { describe, expect, it } from "vitest";
import { generateDiff } from "../../../src/utils/diff.js";

describe("统一差异", () => {
  it("在插入后重新对齐，保留三行上下文和区块偏移", () => {
    const old = Array.from({ length: 20 }, (_, i) => `line${i + 1}\n`).join("");
    const next = old.replace("line5\n", "added\nline5\n").replace("line16\n", "");
    const diff = generateDiff(old, next, "正文.ts");
    expect(diff).toEqual(
      [
        "--- a/正文.ts",
        "+++ b/正文.ts",
        "@@ -2,6 +2,7 @@",
        " line2",
        " line3",
        " line4",
        "+added",
        " line5",
        " line6",
        " line7",
        "@@ -13,7 +14,6 @@",
        " line13",
        " line14",
        " line15",
        "-line16",
        " line17",
        " line18",
        " line19",
      ].join("\n"),
    );
  });
  it("支持空文件、缺少末尾换行及新建和删除", () => {
    expect(generateDiff("a", "a")).toEqual("");
    expect(generateDiff(undefined, "a\n")).toEqual(
      "--- /dev/null\n+++ b/file\n@@ -0,0 +1,1 @@\n+a",
    );
    expect(generateDiff("a", undefined)).toEqual(
      "--- a/file\n+++ /dev/null\n@@ -1,1 +0,0 @@\n-a\n\\ No newline at end of file",
    );
    expect(generateDiff(undefined, "")).toEqual("--- /dev/null\n+++ b/file");
  });
});
