import {
  constants,
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isSensitivePath } from "../utils/path.js";
import { containsSecret } from "../utils/redact.js";

export type Access = "read" | "write" | "rules" | "config" | "agents";

const device = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const stores = new Set<string>([join(homedir(), ".config", "code-agent")]);

function deny(): never {
  throw Object.assign(new Error("路径不存在、越界或受保护"), { code: "POLICY_DENIED" });
}

export function protectStore(path: string): void {
  stores.add(resolve(path));
  if (existsSync(path)) stores.add(realpathSync.native(path));
}

export function workspaceRoot(cwd = process.cwd()): string {
  const start = realpathSync.native(cwd);
  let dir = start;
  while (true) {
    if (existsSync(join(dir, ".git"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return start;
    dir = parent;
  }
}

function inside(base: string, target: string): boolean {
  const rel = relative(base, target);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export function verifyPattern(pattern: string): void {
  if (!pattern || pattern.length > 1024 || /(^[!/\\]|[:\\\0]|(^|\/)\.\.(\/|$))/.test(pattern))
    deny();
}

export class WorkspaceFS {
  readonly root: string;
  readonly cwd: string;
  private readonly rootId: string;
  private readonly start: string;

  constructor(cwd = process.cwd()) {
    this.start = resolve(cwd);
    this.cwd = realpathSync.native(cwd);
    this.root = workspaceRoot(this.cwd);
    this.rootId = this.identity();
  }

  private identity(): string {
    const stat = lstatSync(this.root, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink() || !stat.ino) deny();
    return [stat.dev, stat.ino, stat.birthtimeNs].join(":");
  }

  check(input: string, access: Access = "read"): string {
    if (
      typeof input !== "string" ||
      !input ||
      this.identity() !== this.rootId ||
      /^[\\/]{2}|^[A-Za-z]:(?![\\/])|\p{Cc}/u.test(input) ||
      input.replace(process.platform === "win32" ? /^[A-Za-z]:/ : /^$/, "").includes(":")
    )
      deny();
    if (process.platform !== "win32" && input.includes("\\")) deny();
    // Windows TEMP can use a DOS 8.3 spelling of the already verified launch path.
    const absolute = resolve(this.cwd, input);
    const target =
      this.start !== this.cwd && inside(this.start, absolute)
        ? resolve(this.cwd, relative(this.start, absolute))
        : absolute;
    if (!inside(this.root, target)) deny();
    for (const store of stores) if (inside(store, target)) deny();
    const rel = relative(this.root, target).split(sep).join("/");
    const internal =
      (access === "rules" &&
        /(?:^|\/)(?:AGENTS\.md|\.code-agent\/rules(?:\/[^/]+\.md)?)$/.test(rel)) ||
      (access === "agents" && /(?:^|\/)\.code-agent\/agents(?:\/[^/]+\.md)?$/.test(rel)) ||
      (access === "config" && target === join(this.cwd, ".code-agent.jsonc"));
    if ((access === "config" || access === "rules" || access === "agents") && !internal) deny();
    if (access === "write" && /(?:^|\/)AGENTS\.md$/i.test(rel)) deny();
    if (!rel) return target;
    const segments = rel.split("/");
    let path = this.root;
    let missing = false;
    for (const [index, part] of segments.entries()) {
      if (
        device.test(part) ||
        /[. ]$/.test(part) ||
        (isSensitivePath(part) &&
          !(
            internal &&
            ((access === "config" && index === segments.length - 1) ||
              (part === ".code-agent" && index >= segments.length - 3))
          ))
      )
        deny();
      path = join(path, part);
      if (missing) continue;
      const st = lstatSync(path, { bigint: true, throwIfNoEntry: false });
      if (!st) {
        if (access === "read") throw Object.assign(new Error("路径不存在"), { code: "TOOL_ERROR" });
        missing = true;
        continue;
      }
      if (
        st.isSymbolicLink() ||
        !st.ino ||
        (!st.isDirectory() && (!st.isFile() || st.nlink !== 1n || index !== segments.length - 1)) ||
        realpathSync.native(path) !== path
      )
        deny();
    }
    return target;
  }

  read(input: string, access: Access = "read"): Buffer {
    const path = this.check(input, access);
    const stat = lstatSync(path, { bigint: true });
    const max =
      access === "config" || access === "rules" || access === "agents"
        ? 1024 * 1024
        : 16 * 1024 * 1024;
    if (!stat.isFile() || stat.size > max) deny();
    const fd = openSync(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    try {
      const opened = fstatSync(fd, { bigint: true });
      if (
        opened.nlink !== 1n ||
        !opened.isFile() ||
        opened.dev !== stat.dev ||
        opened.ino !== stat.ino ||
        opened.size > max
      )
        deny();
      this.check(path, access);
      const data = readFileSync(fd);
      const after = fstatSync(fd, { bigint: true });
      if (after.size !== opened.size || after.mtimeNs !== opened.mtimeNs || after.nlink !== 1n)
        deny();
      if (access !== "config" && containsSecret(data.toString("utf8"))) deny();
      return data;
    } finally {
      closeSync(fd);
    }
  }

  *files(path: string, signal?: AbortSignal): Generator<string> {
    const dir = this.check(path);
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      signal?.throwIfAborted();
      let file: string;
      try {
        file = this.check(join(dir, item.name));
      } catch {
        continue;
      }
      if (item.isDirectory()) yield* this.files(file, signal);
      else if (item.isFile()) yield file;
    }
  }
}
