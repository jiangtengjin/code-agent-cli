import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { resolveTrust } from "../permissions/trust.js";
import { windowsLauncher } from "./windows-launcher.js";
import { WorkspaceFS } from "./workspace.js";

const compiler = join(
  process.env.SystemRoot ?? "C:\\Windows",
  "Microsoft.NET",
  "Framework64",
  "v4.0.30319",
  "csc.exe",
);
function supported(): boolean {
  return process.platform === "win32" && process.arch === "x64" && existsSync(compiler);
}

export function sandboxStatus(): string {
  return supported()
    ? "Windows LPAC + Job（仅 node，启动时验证）"
    : "SANDBOX_UNAVAILABLE：此环境没有可用的 Windows 隔离后端";
}

export function sandboxUnavailable(): Error {
  return Object.assign(
    new Error("SANDBOX_UNAVAILABLE：无法创建受限进程，仅支持 Windows x64 上的 node 命令"),
    { code: "SANDBOX_UNAVAILABLE" },
  );
}

// Bound both volume and number of inputs. Never copy links, secrets or session data.
function snapshot(workspace: WorkspaceFS, dest?: string, signal?: AbortSignal): string {
  const hash = createHash("sha256");
  let size = 0;
  let count = 0;
  for (const file of workspace.files(workspace.root, signal)) {
    let content: Buffer;
    try {
      content = workspace.read(file);
    } catch {
      continue;
    }
    const rel = relative(workspace.root, file);
    size += content.length;
    if (size > 128 * 1024 * 1024 || ++count > 10000) throw sandboxUnavailable();
    hash.update(JSON.stringify([rel, content.length])).update(content);
    if (dest) {
      const path = join(dest, rel);
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      writeFileSync(path, content, { flag: "wx", mode: 0o600 });
    }
  }
  return hash.digest("hex");
}

export function quoteNodeArgument(value: string): string {
  return `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}

export function prepareSandbox(
  command: string,
  cwd = ".",
  signal?: AbortSignal,
  launchDirectory = process.cwd(),
) {
  signal?.throwIfAborted();
  const trust = resolveTrust(launchDirectory);
  if (!trust.trusted)
    throw Object.assign(new Error("必须先信任当前工作区"), { code: "POLICY_DENIED" });
  const parsed = /^\s*node(?:\.exe)?\s+([^\0\r\n]+)$/i.exec(command);
  if (!supported() || !parsed) throw sandboxUnavailable();
  const workspace = new WorkspaceFS(launchDirectory);
  const dir = workspace.check(cwd);
  const temp = realpathSync.native(tmpdir());
  if (temp === workspace.root || temp.startsWith(workspace.root + sep)) throw sandboxUnavailable();
  const root = mkdtempSync(join(temp, "code-agent-job-"));
  const work = join(root, "work");
  const runtime = join(root, "runtime");
  const scratch = join(root, "temp");
  const helper = join(root, "launcher.exe");
  const env = {
    APPDATA: process.env.APPDATA ?? "",
    SystemDrive: process.env.SystemDrive ?? "C:",
    WINDIR: process.env.SystemRoot ?? "C:\\Windows",
    ProgramData: process.env.ProgramData ?? "",
    LOCALAPPDATA: process.env.LOCALAPPDATA ?? "",
    USERPROFILE: process.env.USERPROFILE ?? "",
    SystemRoot: process.env.SystemRoot ?? "C:\\Windows",
    TEMP: scratch,
    TMP: scratch,
  };
  const cleanup = () => {
    if (existsSync(helper))
      spawnSync(helper, [], { cwd: root, env, windowsHide: true, timeout: 5000 });
    rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  };
  try {
    for (const folder of [work, runtime, scratch]) mkdirSync(folder, { mode: 0o700 });
    writeFileSync(join(root, "launcher.cs"), windowsLauncher, { flag: "wx", mode: 0o600 });
    const built = spawnSync(
      compiler,
      [
        "/nologo",
        "/noconfig",
        "/r:System.dll",
        "/platform:x64",
        "/out:launcher.exe",
        "launcher.cs",
      ],
      {
        cwd: root,
        env,
        windowsHide: true,
        timeout: 15000,
      },
    );
    if (built.status !== 0) throw sandboxUnavailable();
    const target = join(work, relative(workspace.root, dir));
    mkdirSync(target, { recursive: true });
    copyFileSync(process.execPath, join(runtime, "node.exe"));
    const digest = snapshot(workspace, work, signal);
    signal?.throwIfAborted();
    const now = resolveTrust(launchDirectory);
    if (!now.trusted || now.digest !== trust.digest) throw sandboxUnavailable();
    return {
      command: helper,
      args: [String(process.pid), target, parsed[1]],
      cwd: root,
      env,
      digest,
      cleanup,
      unchanged: () => snapshot(workspace, undefined, signal) === digest,
    };
  } catch (error) {
    cleanup();
    throw error;
  }
}
