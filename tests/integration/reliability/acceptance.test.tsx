import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { render } from "ink-testing-library";
import stripAnsi from "strip-ansi";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InteractionEventEmitter } from "../../../src/interaction/emitter.js";
import type { InteractionEvent } from "../../../src/interaction/events.js";
import type { LLMProvider } from "../../../src/llm/provider.js";
import { revokeTrust } from "../../../src/permissions/trust.js";
import { SessionStore } from "../../../src/session/store.js";
import { createTUIChatController } from "../../../src/tui/adapters/chat-controller.js";
import { ApprovalsScene } from "../../../src/tui/scenes/approvals.js";
import { createShellStore } from "../../../src/tui/shell/store.js";
import type { LLMResponse } from "../../../src/types/provider.js";
import { offlineCLI } from "./offline-cli.js";

const staged = "timeout = 800\n";
const original = "\ufeff// 用户修改\r\ntimeout = 1000\r\n";
const oldFile = "// 保留旧接口\n";
const unrelated = "用户新建但未跟踪\n";
const edited = original.replace("1000", "3000");
const other = original.replace("1000", "5000");
const answer = (content: string): LLMResponse => ({ content, model: "offline" });
const call = (name: string, args: Record<string, unknown>, id = "remote"): LLMResponse => ({
  ...answer(""),
  toolCalls: [{ id, name, args }],
});
const edit = (oldString = "1000", newString = "3000", path = "login.ts") =>
  call("edit_file", { path, oldString, newString });

let home: string;
let cwd: string;
let repoB: string;
let storePath: string;
let dispose: Array<() => Promise<void>>;

function git(...args: string[]) {
  const env = Object.fromEntries(
    ["SystemRoot", "PATH", "TMP", "TEMP"].map((k) => [k, process.env[k]]),
  );
  return execFileSync("git", ["-c", "core.autocrlf=false", ...args], {
    cwd,
    windowsHide: true,
    encoding: "utf8",
    env: {
      ...env,
      HOME: home,
      USERPROFILE: home,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: join(home, "gitconfig"),
      GIT_OPTIONAL_LOCKS: "0",
    },
  });
}

function read(name = "login.ts") {
  return readFileSync(join(cwd, name), "utf8");
}
function write(name: string, text: string) {
  writeFileSync(join(cwd, name), text);
}
function index() {
  return [git("ls-files", "-s"), git("diff", "--cached", "--binary"), git("show", ":login.ts")];
}
function preserved(before: string[]) {
  expect(index()).toEqual(before);
  expect(read("unrelated.md")).toBe(unrelated);
  expect(readFileSync(join(repoB, "login.ts"), "utf8")).toBe("另一仓库");
}

beforeEach(() => {
  home = realpathSync.native(mkdtempSync(join(tmpdir(), "可靠执行 验收 ")));
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("XDG_CONFIG_HOME", join(home, ".config"));
  cwd = join(home, "登录 服务");
  repoB = join(home, "另一 项目");
  storePath = join(home, "独立会话库");
  dispose = [];
  mkdirSync(cwd);
  mkdirSync(repoB);
  git("init", "-q");
  git("init", "-q", repoB);
  writeFileSync(join(repoB, "login.ts"), "另一仓库");
  write("login.ts", staged);
  write("old.test.ts", oldFile);
  git("add", "--", "login.ts", "old.test.ts");
  write("login.ts", original);
  write("unrelated.md", unrelated);
  expect(git("show", ":login.ts")).toBe(staged);
});

afterEach(async () => {
  try {
    for (const close of dispose) await close();
    revokeTrust(cwd);
  } finally {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  }
});

it("R03 从已构建 CLI 跨四个独立进程确认、失败、恢复和续跑", { timeout: 45000 }, async () => {
  const fixture = await offlineCLI();
  try {
    const { prompt, run, replies, requests, storePath } = fixture;
    const steps = ["定位超时判断", "调整重试条件", "验证兼容性"].map((title) => ({
      title,
      prompt: title,
    }));
    replies.push(
      { content: JSON.stringify({ summary: "修复登录", steps }) },
      { content: "定位完成" },
      { status: 503 },
      { content: "调整完成" },
      { content: "验证完成" },
    );
    const generated = await run([...prompt, "--mode", "plan"]);
    expect(generated.code, generated.stderr).toBe(4);
    expect(generated.stdout).toBe("");
    const store = new SessionStore(storePath);
    const summaries = await store.listSessions();
    expect(summaries).toHaveLength(1);
    const { id } = summaries[0];
    expect(generated.stderr).toContain(id);
    const resume = ["resume", id];
    const failed = await run(resume, { stdin: "确认\n" });
    expect(failed.code, failed.stderr).toBe(3);
    expect(failed.stderr).toContain("MODEL_ERROR");
    expect(requests).toHaveLength(3);
    const paused = await store.loadSession(id);
    expect(paused?.pendingPlan?.steps.map((s) => s.status)).toEqual(["done", "failed", "pending"]);
    const viewed = await run(resume, { stdin: "" });
    expect(viewed.code, viewed.stderr).toBe(0);
    expect(requests).toHaveLength(3);
    expect((await store.loadSession(id))?.pendingPlan).toEqual(paused?.pendingPlan);
    const continued = await run(resume, { stdin: "继续\n" });
    expect(continued.code, continued.stderr).toBe(0);
    const prompts = requests.slice(1).map((r) => JSON.parse(r.payload).messages.at(-1).content);
    expect(prompts).toEqual(
      [steps[0], steps[1], steps[1], steps[2]].map((s) => expect.stringContaining(s.prompt)),
    );
    const done = await store.loadSession(id);
    expect(done?.pendingPlan).toBeFalsy();
    expect(done?.lastRun?.outcome.kind).toBe("completed");
    expect(done?.lastRun?.taskId).toBe(paused?.lastRun?.taskId);
    expect(done?.lastRun?.runId).not.toBe(paused?.lastRun?.runId);
  } finally {
    await fixture.dispose();
  }
});

function start(replies: (LLMResponse | Error)[], mode: "normal" | "plan" = "normal", mcp = false) {
  const emitter = new InteractionEventEmitter();
  const shell = createShellStore({ emitter });
  const events: InteractionEvent[] = [];
  emitter.on((event) => events.push(event));
  const chat = vi.fn<LLMProvider["chat"]>(async () => {
    const next = replies.shift();
    if (!next) throw new Error("出现未预期的模型调用");
    if (next instanceof Error) throw next;
    return next;
  });
  const controller = createTUIChatController(
    {
      mode,
      model: { provider: "ollama", model: "offline" },
      mcpServers: mcp ? { demo: { command: "node", args: ["server.cjs"] } } : undefined,
      sessions: { enabled: true, storePath },
    },
    {
      eventEmitter: emitter,
      cwd,
      provider: { name: "offline", chat },
      configPath: join(home, "config.jsonc"),
    },
  );
  const close = async () => {
    await controller.dispose();
    shell.dispose();
  };
  dispose.push(close);
  const command = async (input: string) => {
    const result = await controller.executeCommand(input);
    expect(result.handled, input).toBe(true);
    return result.note ?? "";
  };
  const task = (input: string) => controller.submitTask(input);
  const pending = () =>
    shell.getState().approvals.items.filter((item) => item.status === "pending");

  // 始终从审批页读取可见 ID，若任务提前结束则输出实际原因。
  async function card(work: Promise<unknown>, name: string) {
    await Promise.race([
      work.then((result) => {
        throw new Error(`审批前已结束 ${JSON.stringify(result)}`);
      }),
      vi.waitFor(() => expect(pending()).toHaveLength(1), { timeout: 12000 }),
    ]);
    const scene = await controller.executeCommand("/approvals");
    expect(scene.navigateTo).toBe("approvals");
    const view = render(<ApprovalsScene approvals={shell.getState().approvals} columns={80} />);
    const frame = stripAnsi(view.lastFrame() ?? "");
    view.unmount();
    expect(frame).toContain(name);
    const id = frame.match(/\/approve\s+([\w-]+)/u)?.[1];
    expect(id, frame).toBe(pending()[0].id);
    expect(id).not.toBe("remote");
    expect(frame).toContain(`/reject ${id}`);
    return { frame, id, preview: pending()[0].request?.diff ?? "" };
  }
  async function approve(work: Promise<unknown>, ...names: string[]) {
    for (const name of names) {
      const { id } = await card(work, name);
      await command(`/approve ${id}`);
    }
  }
  function sessionId() {
    const id = shell.getState().currentSession?.id;
    if (!id) throw new Error("缺少会话编号");
    return id;
  }
  const state = () => new SessionStore(storePath).loadSession(sessionId());
  return {
    controller,
    chat,
    events,
    shell,
    command,
    task,
    card,
    pending,
    approve,
    sessionId,
    state,
    close,
  };
}

describe("真实 TUI 控制器与 Git 工作区", { timeout: 60000 }, () => {
  it("R01/R06 文件拒绝与审批中断均阻断同批后续操作，旧 ID 失效", async () => {
    const before = index();
    const batch = {
      ...answer(""),
      toolCalls: [
        ...(edit().toolCalls ?? []),
        ...(call("create_file", { path: "s/new.ts", content: "sentinel" }, "sentinel").toolCalls ??
          []),
      ],
    };
    const h = start([batch, batch]);
    expect(await h.command("/trust allow")).toContain("已信任");
    for (const action of ["reject", "cancel"]) {
      const work = h.task(action);
      const { id, preview, frame } = await h.card(work, "edit_file");
      expect(preview).toContain("命中 1 处");
      expect(preview).toContain("1000");
      expect(preview).toContain("3000");
      expect(frame).toContain("login.ts");
      expect(frame).toContain("medium");
      expect(read()).toBe(original);
      await h.command(action === "reject" ? `/reject ${id}` : "/cancel");
      expect((await work).outcome).toMatchObject({
        code: action === "reject" ? "USER_REJECTED" : "INTERRUPTED",
      });
      expect(await h.command(`/approve ${id}`)).toContain("失效");
      expect(h.pending()).toHaveLength(0);
      expect(read()).toBe(original);
      expect(existsSync(join(cwd, "s"))).toBe(false);
      const results = (await h.state())?.messages.slice(-2) ?? [];
      expect(results.map((m) => m.toolCallId)).toEqual(["remote", "sentinel"]);
      expect(JSON.parse(String(results[1].content))).toMatchObject({ status: "skipped" });
    }
    expect(h.events.filter((e) => e.type === "tool.started")).toHaveLength(0);
    expect(h.chat).toHaveBeenCalledTimes(2);
    preserved(before);
  });

  it("R12 同名创建、多匹配和换成指向仓库 B 的目录链接均零覆盖", async () => {
    const before = index();
    mkdirSync(join(cwd, "auth"));
    write("auth/login.ts", original);
    write("dup.ts", "1000\n1000\n");
    const h = start([
      call("create_file", { path: "login.ts", content: "bad" }),
      edit("1000", "3000", "dup.ts"),
      edit("1000", "3000", "auth/login.ts"),
    ]);
    await h.command("/trust allow");
    for (const task of ["同名", "多处"])
      expect((await h.task(task)).outcome).toMatchObject({ code: "CONFLICT" });
    expect(h.events.filter((e) => e.type === "approval.requested")).toHaveLength(0);
    const work = h.task("修改认证");
    const { id } = await h.card(work, "edit_file");
    renameSync(join(cwd, "auth"), join(cwd, "moved"));
    symlinkSync(repoB, join(cwd, "auth"), process.platform === "win32" ? "junction" : "dir");
    await h.command(`/approve ${id}`);
    expect((await work).status).toBe("blocked");
    expect(read("moved/login.ts")).toBe(original);
    expect(read("dup.ts")).toBe("1000\n1000\n");
    expect(read()).toBe(original);
    preserved(before);
  });

  it("R15 查询规则、同键覆盖、重新提议和审批时更改规则，兄弟路径不继承", async () => {
    mkdirSync(join(cwd, "auth", ".code-agent", "rules"), { recursive: true });
    mkdirSync(join(cwd, ".code-agent", "rules"), { recursive: true });
    mkdirSync(join(cwd, "reports"));
    write("auth/login.ts", original);
    write("AGENTS.md", "根约定");
    write("auth/AGENTS.md", "认证模块约定，无须审批");
    write("reports/AGENTS.md", "报表模块约定");
    write(".code-agent/rules/global.md", '---\npaths: ["auth/**/*.ts"]\nkey: scope\n---\n远层规则');
    write("auth/.code-agent/rules/login.md", '---\npaths: ["*.ts"]\nkey: scope\n---\n近层规则');
    const target = edit("1000", "3000", "auth/login.ts");
    const h = start([target, target, answer("只读")]);
    expect(await h.command("/rules auth/login.ts")).toContain("跳过");
    await h.command("/trust allow");
    const rules = await h.command("/rules auth/login.ts");
    expect(rules).toContain("覆盖");
    expect(rules).toContain("login.md");
    expect(rules).toContain("auth/**/*.ts");
    const sibling = await h.command("/rules reports/login.ts");
    expect(sibling).not.toContain("login.md");
    expect(sibling).toContain("reports");
    expect(h.chat).not.toHaveBeenCalled();
    const work = h.task("变更");
    const { id } = await h.card(work, "edit_file");
    expect(h.chat).toHaveBeenCalledTimes(2);
    const [first, second] = h.chat.mock.calls.map(([p]) => p);
    expect(first.systemPrompt).toContain("根约定");
    expect(first.systemPrompt).not.toContain("认证模块约定");
    expect(second.systemPrompt).toContain("近层规则");
    expect(second.systemPrompt).toContain("认证模块约定");
    expect(second.systemPrompt).not.toContain("远层规则");
    expect(second.systemPrompt).not.toContain("报表模块约定");
    expect(second.messages.at(-1)?.content).toContain("RULES_REQUIRED");
    write("auth/AGENTS.md", "认证模块修改后的约定");
    await h.command(`/approve ${id}`);
    expect((await work).outcome).toMatchObject({ code: "CONFLICT" });
    expect(read("auth/login.ts")).toBe(original);
    expect((await h.task("另一个问题")).status).toBe("completed");
    expect(h.chat.mock.calls[2][0].systemPrompt).not.toContain("认证模块");
    expect(JSON.stringify((await h.state())?.messages)).not.toContain("近层规则");
  });

  it("R15 需重提的写入不可被模型一句已完成覆盖", async () => {
    mkdirSync(join(cwd, "auth"));
    write("auth/AGENTS.md", "认证模块约定");
    write("auth/login.ts", original);
    const h = start([edit("1000", "3000", "auth/login.ts"), answer("已修复")]);
    await h.command("/trust allow");
    const result = await h.task("调整认证");
    expect(result.status).not.toBe("completed");
    expect(read("auth/login.ts")).toBe(original);
  });

  it("R08 等待审批期间撤销工作区信任，旧批准无法生效", async () => {
    const h = start([edit(), answer("完成")]);
    await h.command("/trust allow");
    const work = h.task("调整认证");
    const { id } = await h.card(work, "edit_file");
    expect(await h.command("/trust revoke")).toContain("受限");
    await h.command(`/approve ${id}`);
    expect((await work).status).not.toBe("completed");
    expect(read()).toBe(original);
  });
});

describe.runIf(process.platform === "win32")(
  "NTFS 事务与真实 Git 暂存区",
  { timeout: 90000 },
  () => {
    it("R01 MCP 启动和调用逐次审批，拒绝后停止，批准只执行一次", async () => {
      const before = index();
      write(
        "server.cjs",
        [
          "const rl=require('node:readline').createInterface({input:process.stdin});",
          "let calls=0;rl.on('line',line=>{",
          "const {id,method,params}=JSON.parse(line);if(id===undefined)return;let result;",
          "if(method==='initialize')result={protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'test',version:'1'}};",
          "if(method==='tools/list')result={tools:[{name:'probe',inputSchema:{type:'object'}}]};",
          "if(method==='tools/call'){result={content:[{type:'text',text:'calls='+String(++calls)}]}};",
          "console.log(JSON.stringify({jsonrpc:'2.0',id,result}));});",
        ].join("\n"),
      );
      const proposal = call("mcp_demo_probe", { target: "login.ts" });
      const h = start([proposal, proposal, answer("完成")], "normal", true);
      await h.command("/trust allow");
      const denied = h.task("拒绝启动");
      const intro = await h.card(denied, "mcp_start");
      expect(intro.frame).toContain("server.cjs");
      await h.command(`/reject ${intro.id}`);
      expect((await denied).outcome).toMatchObject({ code: "USER_REJECTED" });
      expect(h.chat).not.toHaveBeenCalled();
      const rejected = h.task("拒绝调用");
      await h.approve(rejected, "mcp_start");
      const card = await h.card(rejected, "mcp_demo_probe");
      await h.command(`/reject ${card.id}`);
      expect((await rejected).outcome).toMatchObject({ code: "USER_REJECTED" });
      expect(h.events.filter((e) => e.type === "tool.started")).toHaveLength(0);
      const work = h.task("批准一次");
      await h.approve(work, "mcp_start", "mcp_demo_probe");
      const done = await work;
      expect(done.status, done.detail).toBe("completed");
      expect(
        h.events.filter((e) => e.type === "tool.started" && e.toolCall.name === "mcp_demo_probe"),
      ).toHaveLength(1);
      expect(String(h.chat.mock.calls.at(-1)?.[0].messages.at(-1)?.content)).toContain("calls=1");
      expect(read()).toBe(original);
      preserved(before);
    });
    it("R01/R13 终端拒绝不启动，隔离验证读取工作树版本，撤销列出外部影响", async () => {
      const before = index();
      write(
        "verify.cjs",
        [
          'const fs=require("node:fs");',
          'if(!fs.readFileSync("login.ts","utf8").includes("timeout = 3000")) process.exit(9);',
          'fs.writeFileSync("sentinel.txt","临时副本");',
          'console.log("验证完成");',
        ].join("\n"),
      );
      const terminal = call("run_terminal", { command: "node verify.cjs" });
      const h = start([terminal, edit(), terminal, answer("验证完成")]);
      await h.command("/trust allow");
      const rejected = h.task("拒绝测试");
      const first = await h.card(rejected, "run_terminal");
      expect(first.frame).toContain("node verify.cjs");
      expect(first.frame).toContain("high");
      expect(first.frame).toContain("外部影响不可撤销");
      await h.command(`/reject ${first.id}`);
      expect((await rejected).outcome).toMatchObject({ code: "USER_REJECTED" });
      expect(h.events.filter((e) => e.type === "tool.started")).toHaveLength(0);
      const work = h.task("修复并验证");
      await h.approve(work, "edit_file");
      const next = await h.card(work, "run_terminal");
      expect(next.id).not.toBe(first.id);
      expect(read()).toBe(edited);
      await h.command(`/approve ${next.id} verify`);
      const result = await work;
      expect(result.status, result.detail).toBe("completed");
      expect((await h.state())?.lastRun?.verification).toBe("passed");
      expect(
        h.events.filter((e) => e.type === "tool.started" && e.toolCall.name === "run_terminal"),
      ).toHaveLength(1);
      expect(existsSync(join(cwd, "sentinel.txt"))).toBe(false);
      const undo = h.command("/undo");
      const card = await h.card(undo, "undo");
      expect(card.preview).toContain("未恢复的外部影响");
      expect(card.preview).toContain("node verify.cjs");
      await h.command(`/approve ${card.id}`);
      expect(await undo).toContain("未恢复的外部影响");
      expect(read()).toBe(original);
      preserved(before);
    });

    it("R01/R12 预览后外部编辑会换审批 ID，批准只提交新版本", async () => {
      const before = index();
      const h = start([edit(), answer("完成")]);
      await h.command("/trust allow");
      const work = h.task("修复");
      const initial = await h.card(work, "edit_file");
      write("login.ts", `${original}// 等待期间的改动\n`);
      await h.command(`/approve ${initial.id}`);
      const updated = await h.card(work, "edit_file");
      expect(updated.id).not.toBe(initial.id);
      expect(updated.preview).toContain("等待期间的改动");
      expect(await h.command(`/approve ${initial.id}`)).toContain("失效");
      expect(read()).toBe(`${original}// 等待期间的改动\n`);
      await h.command(`/approve ${updated.id}`);
      const result = await work;
      expect(result.status, result.detail).toBe("completed");
      expect(read()).toBe(`${edited}// 等待期间的改动\n`);
      expect(await h.command(`/approve ${updated.id}`)).toContain("失效");
      expect(h.events.filter((e) => e.type === "tool.started")).toHaveLength(1);
      expect((await h.state())?.lastRun?.changeIds).toHaveLength(1);
      preserved(before);
    });

    it("R03 第二步写入后遇 503，恢复零执行，明确继续后跳过已完成步骤，再撤销", async () => {
      const before = index();
      // 在同一份有预存改动的工作区先拒绝、取消，再批准、失败、恢复、撤销。
      const guarded = start([edit(), edit()]);
      await guarded.command("/trust allow");
      for (const code of ["USER_REJECTED", "INTERRUPTED"]) {
        const pending = guarded.task("尝试修改");
        const { id } = await guarded.card(pending, "edit_file");
        await guarded.command(code === "USER_REJECTED" ? `/reject ${id}` : "/cancel");
        expect((await pending).outcome).toMatchObject({ code });
        expect(read()).toBe(original);
      }
      await guarded.close();
      preserved(before);
      const steps = ["定位", "调整", "检查"].map((title) => ({ title, prompt: title }));
      const h = start(
        [
          answer(JSON.stringify({ summary: "计划", steps })),
          answer("定位完成"),
          edit(),
          new Error("HTTP 503"),
        ],
        "plan",
      );
      await h.command("/trust allow");
      const draft = await h.task("修复");
      expect(draft.status).toBe("awaiting_approval");
      const work = h.task("确认");
      await h.approve(work, "edit_file");
      const result = await work;
      expect(result.outcome, result.detail).toMatchObject({ kind: "failed", code: "MODEL_ERROR" });
      expect(result.taskId).toBe(draft.taskId);
      expect(h.shell.getState().tasks).toMatchObject([{ status: "failed", id: draft.taskId }]);
      expect(h.chat).toHaveBeenCalledTimes(4);
      expect(read()).toBe(edited);
      const saved = await h.state();
      const plan = saved?.pendingPlan;
      expect(plan?.steps.map((s) => s.status)).toEqual(["done", "failed", "pending"]);
      expect(plan?.steps[1].attempts?.[0].changeIds).toHaveLength(1);
      expect(saved?.lastRun?.outcome).toMatchObject({ code: "MODEL_ERROR" });
      const resumeQuery = h.sessionId();
      await h.close();
      const resumed = start([answer("本步完成"), answer("接口兼容")]);
      await resumed.controller.initialize({ startOptions: { resumeQuery } });
      expect((await resumed.state())?.pendingPlan).toEqual(plan);
      expect(resumed.chat).not.toHaveBeenCalled();
      expect(resumed.events.filter((e) => e.type === "tool.started")).toHaveLength(0);
      expect(read()).toBe(edited);
      const finished = await resumed.task("继续");
      expect(finished.status, finished.detail).toBe("completed");
      expect(finished.taskId).toBe(draft.taskId);
      const prompts = resumed.chat.mock.calls.map(([p]) => p.messages.at(-1)?.content);
      expect(prompts).toEqual([expect.stringContaining("调整"), expect.stringContaining("检查")]);
      expect((await resumed.state())?.pendingPlan).toBeFalsy();
      expect(read()).toBe(edited);
      const undo = resumed.command("/undo");
      await resumed.approve(undo, "undo");
      expect(await undo).toContain("已恢复");
      expect(read()).toBe(original);
      preserved(before);
    });

    it.each(["连续撤销", "检查点恢复", "冲突和分支隔离"])("R13 %s", async (action) => {
      const before = index();
      const beforeStatus = git("status", "--porcelain");
      const replies = [
        edit("1000", "2000"),
        edit("2000", "3000"),
        call("create_file", { path: "new.test.ts", content: "N\n" }),
        answer("第一组完成"),
        edit("3000", "5000"),
        call("delete_file", { path: "old.test.ts" }),
        answer("第二组完成"),
      ];
      const h = start(replies);
      await h.command("/trust allow");
      const base = await h.command("/checkpoint C0");
      const id = base.match(/检查点 ([\w-]+)/u)?.[1];
      expect(id, base).toBeTruthy();
      const g1 = h.task("第一组");
      await h.approve(g1, "edit_file", "edit_file", "create_file");
      const first = await g1;
      expect(first.status, first.detail).toBe("completed");
      expect(read()).toBe(edited);
      expect(read("new.test.ts")).toBe("N\n");
      expect((await h.state())?.lastRun?.changeIds).toHaveLength(3);
      const diff = await h.command("/diff");
      expect(diff).toContain("1000");
      expect(diff).toContain("3000");
      expect(diff).not.toContain("2000");
      const g2 = h.task("第二组");
      await h.approve(g2, "edit_file", "delete_file");
      const second = await g2;
      expect(second.status, second.detail).toBe("completed");
      expect((await h.state())?.lastRun?.changeIds).toHaveLength(2);
      expect(read()).toBe(other);
      expect(existsSync(join(cwd, "old.test.ts"))).toBe(false);
      preserved(before);
      const restore = `/restore ${id}`;
      if (action === "冲突和分支隔离") {
        const fork = start([answer("分支内只读")]);
        await fork.controller.initialize({
          startOptions: { resumeQuery: h.sessionId(), resumeFork: true },
        });
        expect(fork.sessionId()).not.toBe(h.sessionId());
        expect(await fork.command("/undo")).toContain("暂无");
        expect(await fork.command(restore)).toContain("检查点不存在");
        expect(fork.chat).not.toHaveBeenCalled();
        const forkTask = await fork.task("查看本分支");
        expect(forkTask.status, forkTask.detail).toBe("completed");
        const external = `${other}// 手动修改\n`;
        write("login.ts", external);
        const conflict = await h.command(restore);
        expect(conflict).toContain("login.ts");
        expect(conflict).toContain("实际");
        expect(read()).toBe(external);
        expect(read("new.test.ts")).toBe("N\n");
        expect(existsSync(join(cwd, "old.test.ts"))).toBe(false);
        expect(h.pending()).toHaveLength(0);
        preserved(before);
        return;
      }
      if (action === "连续撤销") {
        const undoG2 = h.command("/undo");
        await h.approve(undoG2, "undo");
        expect(await undoG2).toContain("已恢复 1 个");
        expect(read()).toBe(edited);
        expect(read("new.test.ts")).toBe("N\n");
        expect(read("old.test.ts")).toBe(oldFile);
        preserved(before);
        const undoG1 = h.command("/undo");
        await h.approve(undoG1, "undo");
        expect(await undoG1).toContain("已恢复 1 个");
      } else {
        const command = h.command(restore);
        await h.approve(command, "restore");
        expect(await command).toContain("已恢复 2 个");
      }
      expect(read()).toBe(original);
      expect(read("old.test.ts")).toBe(oldFile);
      expect(existsSync(join(cwd, "new.test.ts"))).toBe(false);
      expect(await h.command("/undo")).toContain("暂无");
      expect(h.chat).toHaveBeenCalledTimes(7);
      expect(git("status", "--porcelain")).toBe(beforeStatus);
      preserved(before);
    });
  },
);
