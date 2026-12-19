import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RunResult } from "../../../src/core/result.js";
import { exportSession } from "../../../src/session/recovery.js";
import { createSessionState } from "../../../src/session/runtime.js";
import { SessionStore } from "../../../src/session/store.js";
import type { PlanState } from "../../../src/types/plan.js";
import type { LLMMessage } from "../../../src/types/provider.js";
import type { CallRecord, SessionState } from "../../../src/types/session.js";

const id = "session-1";
const createdAt = "2026-12-19T05:00:00.000Z";
const usage = { calls: 1, promptTokens: 12, completionTokens: 5, totalTokens: 17 };
const run: RunResult = {
  runId: "run-1",
  taskId: "task-1",
  iterations: 1,
  verification: "not_requested",
  changeIds: [],
  diagnostics: [],
  outcome: { kind: "failed", code: "MODEL_ERROR", message: "HTTP 503" },
};
const plan: PlanState = {
  planId: "plan-1",
  taskId: "task-1",
  revision: 2,
  phase: "executing",
  cursor: 1,
  summary: "修复",
  originalTask: "登录测试",
  steps: [
    { title: "定位", prompt: "定位", status: "done" },
    { title: "调整", prompt: "调整", status: "running" },
    { title: "验证", prompt: "验证", status: "pending" },
  ],
};
const external: CallRecord = {
  callId: "run-1/main/1/1",
  at: createdAt,
  name: "run_terminal",
  target: "node verify.cjs",
  external: true,
  fingerprint: "digest",
};
function request(ids: string[]): LLMMessage {
  return {
    role: "assistant",
    content: null,
    toolCalls: ids.map((id) => ({
      id,
      type: "function",
      function: { name: external.name, arguments: "{}" },
    })),
  };
}

let dir: string;
let store: SessionStore;
let sessionDir: string;
let transcript: string;
let snapshot: string;
const restart = () => new SessionStore(dir);
function state(overrides: Partial<SessionState> = {}): SessionState {
  return {
    ...createSessionState({
      sessionId: id,
      workspaceKey: "project-A",
      workspacePath: "/repo-A",
      now: createdAt,
      kind: "interactive",
      mode: "plan",
      title: "登录测试",
    }),
    ...overrides,
  };
}
const message = async (content: string) =>
  store.appendEvent(id, { type: "message", createdAt, message: { role: "user", content } });
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "会话 恢复 "));
  sessionDir = join(dir, "sessions", id);
  transcript = join(sessionDir, "transcript.jsonl");
  snapshot = join(sessionDir, "state.json");
  store = restart();
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("SessionStore v2 断点和校验", () => {
  it("从旧快照只补读较新事件，保留结论和用量，显式 null 清计划", async () => {
    await message("已有历史");
    const previous = state({
      messages: [{ role: "user", content: "已有历史" }],
      pendingPlan: plan,
    });
    await store.saveSession(previous);
    expect(previous).toMatchObject({ schemaVersion: 2, lastSeq: 1 });
    await message("新输入");
    await store.appendEvent(id, { type: "plan", createdAt, planState: null });
    await store.appendEvent(id, { type: "run", createdAt, run, usage, final: true });

    const loaded = await restart().loadSession(id);
    expect(loaded).toMatchObject({ schemaVersion: 2, lastSeq: 4, lastRun: run, usage });
    expect(loaded?.pendingPlan).toBeUndefined();
    expect(loaded?.messages.map((m) => m.content)).toEqual(["已有历史", "新输入"]);
    expect(await restart().loadSession(id)).toEqual(loaded);
    expect(JSON.parse(await readFile(snapshot, "utf8")).lastSeq).toBe(1);
    await expect(restart().checkVersion(previous)).rejects.toThrow();
  });

  it("隔离被截断的尾行，后续写入保留中文前缀和递增 seq", async () => {
    await store.saveSession(state());
    await message("完整的中文行");
    const before = await readFile(transcript, "utf8");
    const tail = '{"type":"message","seq":2,"message":{"content":"未写完';
    await appendFile(transcript, tail);
    const writer = restart();
    const restored = await writer.loadSession(id);
    expect(restored?.readOnly).toBeUndefined();
    expect(restored?.messages).toEqual([{ role: "user", content: "完整的中文行" }]);
    expect(await readFile(transcript, "utf8")).toBe(before + tail);
    await writer.appendEvent(id, { type: "status", createdAt, status: "idle" });
    const archived = (await readdir(sessionDir)).find((name) => name.endsWith(".partial"));
    expect(archived).toBeDefined();
    const evidence = JSON.parse(await readFile(join(sessionDir, String(archived)), "utf8"));
    expect(evidence).toEqual({ reason: "truncated", bytes: Buffer.byteLength(tail) });
    const updated = await readFile(transcript, "utf8");
    expect(updated.startsWith(before)).toBe(true);
    expect(
      updated
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line).seq),
    ).toEqual([1, 2]);
  });

  it.each(["{ broken", JSON.stringify({ type: "status", seq: 3, status: "idle", createdAt })])(
    "中段异常或序号缺口进入只读，保留原始证据 %s",
    async (bad) => {
      await store.saveSession(state());
      await message("第一条");
      await appendFile(
        transcript,
        `${bad}\n${JSON.stringify({ type: "status", seq: 4, status: "idle", createdAt })}\n`,
      );
      const bytes = await readFile(transcript);
      const writer = restart();
      const loaded = await writer.loadSession(id);
      expect(loaded?.readOnly).toBeTruthy();
      await expect(writer.appendEvent(id, { type: "clear", createdAt })).rejects.toThrow();
      await expect(writer.saveSession(loaded as SessionState)).rejects.toThrow();
      expect(await readFile(transcript)).toEqual(bytes);
    },
  );

  it("快照和索引损坏时根据元数据及完整事件恢复会话与失败信息", async () => {
    await store.saveSession(state());
    await message("检查登录超时");
    await store.appendEvent(id, { type: "run", createdAt, run, usage, final: true });
    await store.saveSession(state({ sessionId: "session-2", title: "第二个会话" }));
    await writeFile(snapshot, "{");
    await writeFile(join(dir, "index.json"), "{");
    const reader = restart();
    const restored = await reader.loadSession(id);
    expect(restored).toMatchObject({
      sessionId: id,
      title: "登录测试",
      mode: "plan",
      workspaceKey: "project-A",
      messages: [{ role: "user", content: "检查登录超时" }],
      lastRun: run,
      usage,
      lastSeq: 2,
    });
    expect((await reader.listSessions()).map((s) => s.id).sort()).toEqual([id, "session-2"]);
    await reader.saveSession(restored as SessionState);
    expect(JSON.parse(await readFile(join(dir, "index.json"), "utf8"))).toHaveLength(2);
    expect(await restart().getSummary(id)).toMatchObject({ lastRun: run });
  });

  it("升级前只备份一次 v1 原始字节，不重复既有历史", async () => {
    await mkdir(sessionDir, { recursive: true });
    const message = { role: "user", content: "旧的输入" } as const;
    const original = JSON.stringify(state({ messages: [message] }), null, 4);
    await writeFile(snapshot, original);
    await writeFile(transcript, `${JSON.stringify({ type: "message", createdAt, message })}\n`);
    const loaded = await store.loadSession(id);
    expect(loaded?.messages).toEqual([message]);
    expect(await readdir(sessionDir)).not.toContain("state.v1.json");
    await store.saveSession(loaded as SessionState);
    expect(JSON.parse(await readFile(snapshot, "utf8"))).toMatchObject({
      schemaVersion: 2,
      lastSeq: 1,
    });
    await restart().saveSession({ ...(loaded as SessionState), title: "后续修改" });
    expect(await readFile(join(sessionDir, "state.v1.json"), "utf8")).toEqual(original);
    expect((await restart().loadSession(id))?.messages).toEqual([message]);
  });

  it("首次升级追加日志后崩溃，从 v1 快照补读带序号的 v2 后缀", async () => {
    await mkdir(sessionDir, { recursive: true });
    const legacy = { role: "user", content: "旧数据" } as const;
    const original = JSON.stringify(state({ messages: [legacy] }));
    await writeFile(snapshot, original);
    await writeFile(
      transcript,
      `${JSON.stringify({ type: "message", createdAt, message: legacy })}\n`,
    );
    await message("升级时的新消息");
    expect(await readFile(snapshot, "utf8")).toBe(original);
    expect(await readFile(join(sessionDir, "state.v1.json"), "utf8")).toBe(original);
    const loaded = await restart().loadSession(id);
    expect(loaded?.messages.map((m) => m.content)).toEqual(["旧数据", "升级时的新消息"]);
    expect(loaded?.lastSeq).toBe(2);
  });

  it("高版本记录只读，拒绝改写快照和追加日志", async () => {
    await mkdir(sessionDir, { recursive: true });
    const original = JSON.stringify(state({ schemaVersion: 3, lastSeq: 0 }));
    await writeFile(snapshot, original);
    await writeFile(transcript, "{future");
    const loaded = await store.loadSession(id);
    expect(loaded?.readOnly).toBeTruthy();
    await expect(store.saveSession(loaded as SessionState)).rejects.toThrow();
    await expect(store.appendEvent(id, { type: "clear", createdAt })).rejects.toThrow();
    expect(await readFile(snapshot, "utf8")).toBe(original);
    expect(await readFile(transcript, "utf8")).toEqual("{future");
    expect((await readdir(sessionDir)).sort()).toEqual(["state.json", "transcript.jsonl"]);
  });
});

describe("中断和工具配对", () => {
  it("无持锁者时只将当前步骤标记为 interrupted，保留同批已完成结果，未知外部动作单列", async () => {
    await store.saveSession(state({ pendingPlan: plan }));
    await store.appendEvent(id, { type: "run", createdAt, run, usage, final: false });
    await store.appendEvent(id, {
      type: "message",
      createdAt,
      message: request(["ok", "busy", "later"]),
    });
    const completed: LLMMessage = {
      role: "tool",
      toolName: external.name,
      toolCallId: "ok",
      content: '{"success":true}',
    };
    await store.appendEvent(id, { type: "message", createdAt, message: completed });
    await store.appendEvent(id, { type: "call", createdAt, call: external });
    const bytes = await readFile(transcript);
    const loaded = await restart().loadSession(id);
    expect(loaded).toMatchObject({
      status: "interrupted",
      usage,
      review: external,
      pendingPlan: {
        cursor: 1,
        phase: "paused",
        steps: [{ status: "done" }, { status: "interrupted" }, { status: "pending" }],
      },
    });
    expect(loaded?.activeRun).toBeUndefined();
    expect(loaded?.inFlight).toBeUndefined();
    expect(loaded?.messages[1]).toEqual(completed);
    expect(loaded?.messages.slice(1).map((m) => m.toolCallId)).toEqual(["ok", "busy", "later"]);
    expect(JSON.parse(String(loaded?.messages[2].content))).toMatchObject({
      success: false,
      effect: "unknown",
    });
    expect(JSON.parse(String(loaded?.messages[3].content))).toMatchObject({
      success: false,
      status: "skipped",
      effect: "none",
    });
    expect(await restart().loadSession(id)).toEqual(loaded);
    expect(await readFile(transcript)).toEqual(bytes);
  });
  it("同批重复 ID 与错配的工具结果均不能擅自修复", async () => {
    await store.saveSession(state({ messages: [request(["same", "same"])] }));
    expect((await restart().loadSession(id))?.readOnly).toBeTruthy();
    await store.saveSession(
      state({
        messages: [
          request(["expected"]),
          { role: "tool", toolCallId: "other", content: "mismatched" },
        ],
      }),
    );
    expect((await restart().loadSession(id))?.readOnly).toBeTruthy();
  });
  it("导出和持久化使用脱敏副本，不导出工具参数或状态字段", async () => {
    const secret = "sk-fake_unique_6688112200";
    const messages: LLMMessage[] = [
      { role: "user", content: `文本 ${secret}` },
      request(["c"]),
      { role: "tool", toolCallId: "c", content: "不应导出工具返回值" },
      { role: "assistant", content: "答案" },
    ];
    const input = state({
      messages,
      lastRun: run,
      title: secret,
      workspaceIdentity: "private-field",
    });
    await store.saveSession(input);
    for (const item of messages)
      await store.appendEvent(id, { type: "message", createdAt, message: item });
    expect(input.title).toBe(secret);
    for (const path of [
      snapshot,
      transcript,
      join(sessionDir, "meta.json"),
      join(dir, "index.json"),
    ]) {
      expect(await readFile(path, "utf8")).not.toContain(secret);
    }
    const result = exportSession(input);
    expect(result).not.toContain(secret);
    expect(result).not.toContain("不应导出工具返回值");
    expect(result).not.toContain("private-field");
    expect(result).not.toContain("run_terminal");
    expect(JSON.parse(result).lastRun).toEqual(run);
  });
});

describe("单写入者和索引锁", () => {
  it("同一会话只允许一个写入者，释放后可重新取得", async () => {
    const release = await store.acquire(id);
    try {
      await expect(restart().acquire(id)).rejects.toMatchObject({ code: "STATE_ERROR" });
      const other = await restart().acquire("another");
      await other();
    } finally {
      await release();
    }
    const second = await restart().acquire(id);
    await second();
    expect(await readdir(sessionDir)).not.toContain("writer.lock");
  });

  it("多个写入者并行保存不同会话不会丢失索引项", async () => {
    const ids = Array.from({ length: 6 }, (_, index) => `session-${index + 1}`);
    await Promise.all(ids.map((sessionId) => restart().saveSession(state({ sessionId }))));
    expect((await restart().listSessions()).map((s) => s.id).sort()).toEqual(ids);
    expect(await readdir(dir)).not.toContain("index.lock");
  });
});
