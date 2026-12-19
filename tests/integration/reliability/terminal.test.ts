import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { setTimeout as pace } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import stripAnsi from "strip-ansi";
import { expect, it, vi } from "vitest";
import { fakeKey, offlineCLI, tool } from "./offline-cli.js";

type Terminal = {
  write: (data: string) => void;
  kill: () => void;
  onData: (cb: (s: string) => void) => void;
  onExit: (cb: (e: { exitCode: number }) => void) => void;
};
const base = process.env.PHASE4_PTY_MODULES;
it.skipIf(!base).each([40, 80])(
  "R06/R07/R17 %i 列真实伪终端输入、拒绝确认、正文和连续中断",
  { timeout: 55000 },
  async (cols) => {
    if (!base) throw new Error("未配置 PTY 库");
    const pty = createRequire(import.meta.url)(join(base, "@lydell", "node-pty"));
    const f = await offlineCLI();
    let proc: Terminal | undefined;
    let closed = false;
    let output = "";
    try {
      const env: Record<string, string> = {
        HOME: f.home,
        USERPROFILE: f.home,
        TMPDIR: f.root,
        TEMP: f.root,
        TMP: f.root,
        NO_COLOR: "1",
        TERM: "xterm-256color",
        LANG: "C.UTF-8",
        XDG_CONFIG_HOME: join(f.home, ".config"),
      };
      for (const key of ["PATH", "SystemRoot", "ComSpec", "WINDIR", "SystemDrive"])
        if (process.env[key]) env[key] = String(process.env[key]);
      const child: Terminal = pty.spawn(
        process.execPath,
        ["--import", pathToFileURL(f.preload).href, f.cli, ...f.trust],
        { name: "xterm-256color", cols, rows: 45, cwd: f.cwd, env, useConpty: true },
      );
      proc = child;
      child.onData((data) => {
        output += data;
      });
      const exit = new Promise<number>((resolve) => {
        child.onExit(({ exitCode }) => {
          closed = true;
          resolve(exitCode);
        });
      });
      const visible = () => stripAnsi(output).replace(/[\r\n]/gu, "");
      async function waitFor(pattern: RegExp) {
        await vi.waitFor(
          () => {
            if (!pattern.test(visible()))
              throw new Error(`未见 ${pattern} 末帧 ${visible().slice(-360)}`);
          },
          { interval: 35, timeout: 8000 },
        );
      }
      async function submit(text: string) {
        output = "";
        child.write(text);
        await waitFor(new RegExp(text));
        // ConPTY 合并同一次读取中的文本和 Enter 时，CLI 会按多行粘贴处理。
        await pace(160);
        output = "";
        child.write("\r");
      }
      await waitFor(/Ctrl\+C/u);
      f.replies.push(
        { calls: [tool("create_file", { path: "forbidden.txt", content: "blocked" })] },
        {
          content: `# HELLO-MD\n\n- list-key\n\ninline ${String.fromCharCode(96)}code-key${String.fromCharCode(96)}\n\n~~~js\nblock-key\n~~~`,
        },
        { hold: true },
      );
      output = "";
      await submit("检查中文路径");
      await waitFor(/A[0-9A-F]{6}/u);
      expect(JSON.parse(f.requests[0].payload).messages.at(-1).content).toContain("检查中文路径");
      const id = visible().match(/A[0-9A-F]{6}/u)?.[0];
      expect(id).toBeTruthy();
      output = "";
      await submit("/approvals");
      await waitFor(new RegExp(`/approve ${id}`));
      output = "";
      child.write(`\x1b[200~/approve ${id}\nY\x1b[201~`);
      await waitFor(/Y/u);
      await pace(120);
      expect(existsSync(join(f.cwd, "forbidden.txt"))).toBe(false);
      expect(f.requests).toHaveLength(1);
      output = "";
      child.write("\x1b");
      await waitFor(/描述你要做的事/u);
      await submit(`/reject ${id}`);
      await waitFor(/rejected/iu);
      await pace(180);
      expect(existsSync(join(f.cwd, "forbidden.txt"))).toBe(false);
      output = "";
      child.write("\x1b");
      await waitFor(/USER_REJECTED/u);
      await submit("输出正文");
      await waitFor(/block-key/u);
      await waitFor(/未指定验证/u);
      await pace(180);
      for (const label of ["HELLO-MD", "list-key", "code-key"]) expect(visible()).toContain(label);
      expect(output).not.toContain(fakeKey);
      output = "";
      await submit("等待取消");
      await vi.waitFor(() => expect(f.requests, visible().slice(-300)).toHaveLength(3), {
        timeout: 6500,
      });
      child.write("\x03");
      await waitFor(/INTERRUPTED|已中断/u);
      await pace(160);
      child.write("\x03");
      expect([0, 130]).toContain(await exit);
      expect(f.requests).toHaveLength(3);
    } finally {
      if (!closed) proc?.kill();
      await f.dispose();
    }
  },
);
