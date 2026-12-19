import { writeSync } from "node:fs";
import { resolve } from "node:path";
import { ChangeStore } from "../../../src/checkpoints/index.js";
import { Journal } from "../../../src/checkpoints/journal.js";

// 仅在子进程内拦截日志边界。通知父进程后同步停住，防止事务继续推进。
function pause(): never {
  writeSync(1, "!");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 45_000);
  throw new Error("未收到父进程的终止信号");
}

async function run() {
  const stage = process.argv[2];
  if (!["prepared", "committed", "restore"].includes(stage)) throw new Error("未知中断点");
  const store = new ChangeStore({
    root: resolve("workspace"),
    storageDir: resolve("storage"),
    sessionId: "r14",
  });
  const append = Journal.prototype.append;
  let compensation: string | undefined;
  Journal.prototype.append = function (event) {
    // NTFS 已提交，但尚未记录提交凭证。重启后不能仅凭内容相同认领变更。
    if (stage === "committed" && event.type === "committed") pause();
    append.call(this, event);
    if (event.type === "prepared") {
      if (stage === "prepared") pause();
      if (event.record.compensates) compensation = event.record.changeId;
    }
    if (stage === "restore" && event.type === "applied" && event.changeId === compensation) pause();
  };
  for (const path of stage === "restore" ? ["a.txt", "b.txt"] : ["a.txt"]) {
    const prepared = await store.prepare("write_file", { path, content: "changed" });
    await store.commit(prepared, { runId: "group", callId: path });
  }
  if (stage === "restore") await store.command("/undo", async () => true);
  throw new Error("未命中事务中断点");
}

void run();
