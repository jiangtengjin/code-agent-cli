import { existsSync, mkdtempSync, realpathSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { LLMProvider } from "../../src/llm/provider.js";
import { revokeTrust, trustWorkspace } from "../../src/permissions/trust.js";
import { checkChild } from "./deepseek-child-case.js";

let cwd: string;
beforeEach(() => {
  cwd = realpathSync.native(mkdtempSync(join(tmpdir(), "child-case-")));
  vi.stubEnv("HOME", cwd);
  vi.stubEnv("USERPROFILE", cwd);
  trustWorkspace(cwd, cwd);
});
afterEach(() => {
  revokeTrust(cwd);
  vi.unstubAllEnvs();
  rmdirSync(cwd);
});

function simulate(path = "child.txt", wrong = false) {
  let turn = 0;
  const chat = vi.fn<LLMProvider["chat"]>(async ({ messages }) => {
    turn++;
    const base = {
      model: "offline",
      content: "",
      usage: { promptTokens: turn, completionTokens: 1, totalTokens: turn + 1 },
    };
    if (turn === 1)
      return {
        ...base,
        toolCalls: [
          {
            id: "parent-id",
            name: "spawn_agent",
            args: { agent_type: "reader", task: "read child.txt" },
          },
        ],
      };
    if (turn === 2)
      return { ...base, toolCalls: [{ id: "child-id", name: "read_file", args: { path } }] };
    const { data } = JSON.parse(String(messages.at(-1)?.content));
    return { ...base, content: wrong ? "wrong" : (data.content ?? data.result) };
  });
  return { name: "offline", chat };
}

it("父子各执行一轮工具调用，父级只收结论并合计四轮用量", async () => {
  const provider = simulate();
  await checkChild(cwd, provider);
  expect(provider.chat).toHaveBeenCalledTimes(4);
  const requests = provider.chat.mock.calls.map(([params]) => params);
  expect(requests[1].messages).toEqual([{ role: "user", content: "read child.txt" }]);
  expect(requests[1].tools?.map((t) => t.name)).toEqual(["read_file"]);
  expect(requests[2].messages[2].toolCallId).toBe("child-id");
  expect(requests[3].messages[2].toolCallId).toBe("parent-id");
  expect(JSON.stringify(requests[3].messages)).not.toContain("child-id");
  expect(existsSync(join(cwd, "child.txt"))).toBe(false);
});

it.each([
  ["../child.txt", false, 2],
  ["child.txt", true, 3],
] as const)("越界读取或子结论有误时中止 %s", async (path, wrong, count) => {
  const provider = simulate(path, wrong);
  await expect(checkChild(cwd, provider)).rejects.toThrow("CHILD_CHECK_FAILED");
  expect(provider.chat).toHaveBeenCalledTimes(count);
});
