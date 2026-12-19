import { randomUUID } from "node:crypto";
import { open, readFile, rename, unlink } from "node:fs/promises";
import { setTimeout as wait } from "node:timers/promises";
import type { SessionEvent, SessionState } from "../types/session.js";
import { redact } from "../utils/redact.js";

export async function lock(path: string, retries = 0): Promise<() => Promise<void>> {
  const token = `${process.pid} ${randomUUID()}`;
  for (let n = 0; ; n++) {
    try {
      const file = await open(path, "wx", 0o600);
      try {
        await file.writeFile(token);
      } finally {
        await file.close();
      }
      return async () => {
        if ((await readFile(path, "utf8")) === token) await unlink(path);
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const owner = await readFile(path, "utf8").catch(() => "");
      const pid = Number(owner.split(" ")[0]);
      if (pid > 0) {
        try {
          process.kill(pid, 0);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "ESRCH") {
            await rename(path, `${path}.stale-${randomUUID()}`).catch(() => {});
            continue;
          }
        }
      }
      if (n >= retries)
        throw Object.assign(new Error("会话写入中，请稍后重试"), { code: "STATE_ERROR" });
      await wait(15);
    }
  }
}

export function replay(state: SessionState, event: SessionEvent) {
  switch (event.type) {
    case "message":
      state.messages.push(event.message);
      if (event.message.role === "tool") state.inFlight = undefined;
      break;
    case "status":
      state.status = event.status;
      if (event.status !== "archived") state.archivedAt = undefined;
      break;
    case "plan":
      state.pendingPlan = event.planState ?? undefined;
      break;
    case "fork":
      state.parentSessionId ??= event.parentSessionId;
      break;
    case "archive":
      state.status = "archived";
      state.archivedAt = event.createdAt;
      break;
    case "clear":
      state.messages = [];
      state.pendingPlan = undefined;
      state.status = "idle";
      state.archivedAt = undefined;
      break;
    case "run":
      state.activeRun = event.final
        ? undefined
        : { runId: event.run.runId, taskId: event.run.taskId };
      if (event.final) state.lastRun = event.run;
      state.usage = event.usage ?? state.usage;
      state.cost = event.cost ?? state.cost;
      break;
    case "call":
      state.inFlight = event.call;
      break;
    case "review":
      state.review = event.review;
      state.inFlight = undefined;
      if (event.fingerprint && event.decision === "applied")
        state.confirmedActions = [...(state.confirmedActions ?? []), event.fingerprint];
      break;
  }
  state.lastSeq = event.seq ?? state.lastSeq;
  state.updatedAt = event.createdAt;
  state.lastActiveAt = event.createdAt;
}

// 只修复有唯一归属的尾批次。恢复时绝不调用模型、工具或旧审批。
export function recover(state: SessionState): SessionState {
  const messages = state.messages;
  if (state.activeRun || state.status === "running" || state.inFlight) {
    state.status = "interrupted";
    state.activeRun = undefined;
  }
  const plan = state.pendingPlan;
  if (plan && state.status === "interrupted") {
    // 上一步的 done 已落盘、下一步还没开始时也只能由“继续”触发。
    if (plan.phase === "executing") plan.phase = "paused";
    for (const [i, step] of plan.steps.entries()) {
      if (step.status === "running") {
        step.status = "interrupted";
        plan.phase = "paused";
        plan.cursor = i;
      }
    }
  }
  let missing = false;
  for (let i = 0; i < messages.length; i++) {
    const calls = messages[i].toolCalls;
    if (!calls?.length) continue;
    if (new Set(calls.map((c) => c.id)).size !== calls.length || calls.some((c) => !c.id)) {
      state.readOnly = "旧工具批次 ID 不明确，请人工核对";
      break;
    }
    for (const call of calls) {
      const next = messages[++i];
      if (next) {
        if (next.role !== "tool" || next.toolCallId !== call.id)
          state.readOnly = "旧消息配对异常，请人工核对";
        continue;
      }
      const unknown =
        !missing && state.inFlight?.external && state.inFlight.name === call.function.name;
      missing = true;
      messages.push({
        role: "tool",
        toolCallId: call.id,
        toolName: call.function.name,
        content: JSON.stringify({
          success: false,
          status: unknown ? "cancelled" : "skipped",
          effect: unknown ? "unknown" : "none",
        }),
      });
    }
  }
  if (state.inFlight?.external) state.review = state.inFlight;
  state.inFlight = undefined;
  return redact(state);
}
export function exportSession(state: SessionState) {
  const messages = state.messages
    .filter((m) => m.role === "user" || m.role === "assistant")
    .map(({ role, content }) => ({ role, content }));
  return JSON.stringify(redact({ messages, lastRun: state.lastRun }), null, 2);
}
