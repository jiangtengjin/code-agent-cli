import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { render } from "ink-testing-library";
import stripAnsi from "strip-ansi";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChangeStore } from "../../../src/checkpoints/index.js";
import { InteractionEventEmitter } from "../../../src/interaction/emitter.js";
import type { InteractionEvent } from "../../../src/interaction/events.js";
import type { LLMProvider } from "../../../src/llm/provider.js";
import { revokePermission } from "../../../src/permissions/policy.js";
import { revokeTrust, trustWorkspace } from "../../../src/permissions/trust.js";
import { SessionPersistence } from "../../../src/session/persistence.js";
import {
  type TUIChatControllerDependencies,
  createTUIChatController,
} from "../../../src/tui/adapters/chat-controller.js";
import { TUIApp } from "../../../src/tui/app.js";
import { createShellStore } from "../../../src/tui/shell/store.js";

let home: string;
let cwd: string;
let permissionFile: string;
let cleanup: Array<() => Promise<void>>;

beforeEach(() => {
  home = realpathSync.native(mkdtempSync(join(tmpdir(), "授权 测试 ")));
  cwd = join(home, "受信任 项目");
  mkdirSync(join(cwd, ".git"), { recursive: true });
  writeFileSync(join(cwd, "login.ts"), "timeout = 1000\n");
  permissionFile = join(home, ".config", "code-agent", "permissions.json");
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("XDG_CONFIG_HOME", join(home, ".config"));
  trustWorkspace(cwd, cwd);
  cleanup = [];
});

afterEach(async () => {
  try {
    for (const close of cleanup) await close();
  } finally {
    revokeTrust(cwd);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  }
});

const servers = {
  alpha: { command: "node", args: ["alpha.cjs"] },
  beta: { command: "node", args: ["beta.cjs"] },
};
function start(mcpManager?: TUIChatControllerDependencies["mcpManager"]) {
  const emitter = new InteractionEventEmitter();
  const store = createShellStore({ emitter, initialState: { activeScene: "approvals" } });
  const events: InteractionEvent[] = [];
  emitter.on((event) => events.push(event));
  const chat = vi.fn<LLMProvider["chat"]>(async ({ messages }) => {
    const last = messages.at(-1);
    const args = { path: "login.ts", oldString: "1000", newString: "3000" };
    return last?.role === "user" && last.content === "修改"
      ? { model: "offline", content: "", toolCalls: [{ id: "remote", name: "edit_file", args }] }
      : { model: "offline", content: "完成" };
  });
  const controller = createTUIChatController(
    {
      mode: "normal",
      model: { provider: "ollama", model: "offline" },
      sessions: { enabled: true, storePath: join(home, "sessions") },
      mcpServers: mcpManager ? servers : undefined,
    },
    {
      eventEmitter: emitter,
      provider: { name: "offline", chat },
      cwd,
      mcpManager,
      configPath: join(home, "config.jsonc"),
    },
  );
  const close = async () => {
    await controller.dispose();
    store.dispose();
  };
  cleanup.push(close);
  const command = async (input: string) => (await controller.executeCommand(input)).note ?? "";
  const edit = () => controller.submitTask("修改");
  const pending = () =>
    store.getState().approvals.items.filter((item) => item.status === "pending");
  const id = async (work: ReturnType<typeof edit>) => {
    await Promise.race([
      vi.waitFor(() => expect(pending()).toHaveLength(1), { timeout: 3500 }),
      work.then((result) => {
        throw new Error(`审批前已结束 ${result.detail}`);
      }),
    ]);
    return pending()[0].id;
  };
  return { controller, store, chat, events, command, edit, pending, id, close };
}

describe("R16 授权与会话", { timeout: 20000 }, () => {
  // 仅替换最终文件提交，使同参数可以反复提议。控制器、预览、策略及会话均使用真实实现。
  function successfulCommit() {
    return vi
      .spyOn(ChangeStore.prototype, "commit")
      .mockResolvedValue({ success: true, changeId: "accepted" });
  }
  it("临时许可只在本控制器生效，切换会话再返回也不会复活", async () => {
    const commit = successfulCommit();
    const a = start();
    const b = start();
    expect((await b.controller.submitTask("另一个会话")).status).toBe("completed");
    const bId = b.store.getState().currentSession?.id;
    const first = a.edit();
    const id = await a.id(first);
    const aId = a.store.getState().currentSession?.id;
    expect(aId).toBeTruthy();
    expect(bId).toBeTruthy();
    expect(bId).not.toBe(aId);
    await a.command(`/approve ${id} session`);
    expect((await first).status).toBe("completed");
    expect(await a.command("/permissions")).toContain("session");
    expect((await a.edit()).status).toBe("completed");
    expect(commit).toHaveBeenCalledTimes(2);
    expect(existsSync(permissionFile)).toBe(false);
    expect(await b.command("/permissions")).toContain("无可用许可");
    const blocked = b.edit();
    await b.command(`/reject ${await b.id(blocked)}`);
    expect((await blocked).status).toBe("blocked");
    await a.command(`/resume ${bId}`);
    expect(a.store.getState().currentSession?.id).toBe(bId);
    expect(await a.command("/permissions")).toContain("无可用许可");
    await a.command(`/resume ${aId}`);
    const again = a.edit();
    expect(await a.id(again)).not.toBe(id);
    expect(await a.command(`/approve ${id}`)).toContain("失效");
    await a.command("/reject");
    expect((await again).status).toBe("blocked");
    expect(commit).toHaveBeenCalledTimes(2);
  });
  it("持久许可仅在执行成功后保存，重建控制器后可查看、复用和撤销", async () => {
    const commit = successfulCommit().mockImplementationOnce(async () => {
      expect(existsSync(permissionFile)).toBe(false);
      return { success: true, changeId: "accepted" };
    });
    const a = start();
    const first = a.edit();
    await a.command(`/approve ${await a.id(first)} persistent`);
    expect((await first).status).toBe("completed");
    await a.close();
    const grants = JSON.parse(readFileSync(permissionFile, "utf8"));
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({
      scope: "persistent",
      name: "edit_file",
      target: join(cwd, "login.ts"),
    });
    expect(grants[0]).not.toHaveProperty("args");
    expect(JSON.stringify(grants)).not.toContain("newString");
    revokeTrust(cwd);
    const next = start();
    await next.command("/trust allow");
    const report = await next.command("/permissions");
    for (const field of [grants[0].id, "persistent", "login.ts", "edit_file"])
      expect(report).toContain(field);
    expect((await next.edit()).status).toBe("completed");
    expect(next.events.filter((e) => e.type === "approval.requested")).toHaveLength(0);
    expect(await next.command(`/permissions revoke ${grants[0].id}`)).toContain("已撤销");
    expect(JSON.parse(readFileSync(permissionFile, "utf8"))).toEqual([]);
    const revoked = next.edit();
    await next.command(`/reject ${await next.id(revoked)}`);
    expect((await revoked).status).toBe("blocked");
    expect(commit).toHaveBeenCalledTimes(2);
  });
  it("工具执行前写入调用日志期间撤销许可，重新裁决后停止提交", async () => {
    const commit = successfulCommit();
    const h = start();
    const first = h.edit();
    await h.command(`/approve ${await h.id(first)} persistent`);
    expect((await first).status).toBe("completed");
    const [grant] = JSON.parse(readFileSync(permissionFile, "utf8"));
    const record = SessionPersistence.prototype.recordCall;
    vi.spyOn(SessionPersistence.prototype, "recordCall").mockImplementation(async function (
      this: SessionPersistence,
      call,
    ) {
      await record.call(this, call);
      if (call) expect(revokePermission(grant.id, cwd)).toBe(true);
    });
    expect((await h.edit()).outcome).toMatchObject({ code: "POLICY_DENIED" });
    expect(commit).toHaveBeenCalledTimes(1);
    expect(await h.command("/permissions")).toContain("无可用许可");
  });
  it("预览失效后用户拒绝新版本，首次的持久许可不得落盘", async () => {
    const commit = successfulCommit();
    const h = start();
    const work = h.edit();
    const old = await h.id(work);
    writeFileSync(join(cwd, "login.ts"), "timeout = 1000\n// 用户修改\n");
    await h.command(`/approve ${old} persistent`);
    const fresh = await h.id(work);
    expect(fresh).not.toBe(old);
    await h.command(`/reject ${fresh}`);
    expect((await work).status).toBe("blocked");
    expect(existsSync(permissionFile)).toBe(false);
    expect(await h.command("/permissions")).toContain("无可用许可");
    expect(commit).not.toHaveBeenCalled();
  });
  it("批准后执行失败不保留授权", async () => {
    successfulCommit().mockRejectedValueOnce(new Error("磁盘已满"));
    const h = start();
    const work = h.edit();
    await h.command(`/approve ${await h.id(work)} session`);
    expect((await work).status).toBe("failed");
    expect(await h.command("/permissions")).toContain("无可用许可");
  });
  it("审批等待中项目配置改变，旧批准立即失效", async () => {
    const commit = successfulCommit();
    const h = start();
    const work = h.edit();
    const id = await h.id(work);
    writeFileSync(join(cwd, ".code-agent.jsonc"), "{}");
    expect(await h.command(`/approve ${id} persistent`)).toContain("失效");
    expect((await work).outcome).toMatchObject({ code: "POLICY_DENIED" });
    expect(h.pending()).toHaveLength(0);
    expect(existsSync(permissionFile)).toBe(false);
    expect(commit).not.toHaveBeenCalled();
  });
});

it(
  "R02 两条 MCP 审批无 ID 不结算，按键只批准第二条，粘贴和旧 ID 无效，中断结算剩余项",
  { timeout: 15000 },
  async () => {
    const started: string[] = [];
    const h = start({
      startAll: async (authorize) => {
        if (!authorize) throw new Error("缺少授权回调");
        await Promise.all(
          Object.entries(servers).map(async ([name, server]) => {
            if (await authorize(name, server)) started.push(name);
          }),
        );
      },
    });
    const view = render(
      <TUIApp
        capabilities={{
          isTTY: true,
          supportsAltScreen: false,
          supportsColor: false,
          level: "compatible",
          reason: "test",
        }}
        shellStore={h.store}
        onExecuteCommand={(input) => h.controller.executeCommand(input)}
        onInterrupt={() => h.controller.interrupt?.()}
      />,
    );
    const frame = () => stripAnsi(view.lastFrame() ?? "");
    const work = h.controller.submitTask("加载服务");
    try {
      await vi.waitFor(() => expect(frame()).toContain("Pending: 2"), { timeout: 3500 });
      const ids = [...frame().matchAll(/(A[A-F\d]{6})\s+Confirm mcp_start/gu)].map((m) => m[1]);
      expect(ids, frame()).toHaveLength(2);
      const [first, second] = ids;
      const candidate = h.pending().find((item) => item.id === second)?.request?.toolCall.args.name;
      expect(candidate).toBeTruthy();
      for (const command of ["/approve", "/reject"]) {
        const note = await h.command(command);
        expect(note).toContain(first);
        expect(note).toContain(second);
      }
      expect(await h.command(`/approve ${first} persistent`)).toContain("仅允许单次");
      expect(h.pending()).toHaveLength(2);
      expect(frame()).not.toContain("persistent");
      view.stdin.write(`\x1b[200~Y\r\n/approve ${first}\n\x1b[201~`);
      await vi.waitFor(() => expect(frame()).toContain("❯ Y"));
      expect(started).toEqual([]);
      expect(h.pending()).toHaveLength(2);
      view.stdin.write("\x1b");
      await vi.waitFor(() => expect(frame()).not.toContain("❯ Y"));
      // 新请求加入时保留已选 ID，排序后它可能已经位于第二行。
      if (frame().includes(`/approve ${second}`)) view.stdin.write("\x1b[A");
      await vi.waitFor(() => expect(frame()).toContain(`/approve ${first}`));
      view.stdin.write("\x1b[B");
      await vi.waitFor(() => expect(frame()).toContain(`/approve ${second}`));
      view.stdin.write("Y");
      await vi.waitFor(() => expect(started).toEqual([candidate]));
      expect(h.pending().map((item) => item.id)).toEqual([first]);
      expect(await h.command(`/approve ${second}`)).toContain("失效");
      expect(await h.command(`/reject ${second}`)).toContain("失效");
      view.stdin.write("\x03");
      expect((await work).outcome).toMatchObject({ code: "INTERRUPTED" });
      expect(await h.command(`/approve ${first}`)).toContain("失效");
      expect(h.pending()).toHaveLength(0);
      const resolved = h.events.filter((event) => event.type === "approval.resolved");
      expect(resolved).toMatchObject([
        { requestId: second, resolution: "approved_once" },
        { requestId: first, resolution: "cancelled" },
      ]);
      expect(started).toEqual([candidate]);
      expect(h.chat).not.toHaveBeenCalled();
      expect(existsSync(permissionFile)).toBe(false);
    } finally {
      view.unmount();
      await h.close();
      await work;
    }
  },
);
