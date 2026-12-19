import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { containsSecret } from "../utils/redact.js";
import type { Receipt } from "./native.js";
import {
  type Candidate,
  ChangeError,
  type FileVersion,
  conflict,
  digest,
  sameVersion,
} from "./preview.js";

export type ChangeRecord = Omit<Candidate, "beforeContent" | "afterContent" | "summary"> & {
  changeId: string;
  runId: string;
  callId: string;
  groupId: string;
  compensates?: string;
  phase: "prepared" | "applied" | "aborted" | "uncertain";
  receipt?: Receipt;
  committed?: boolean;
  createdAt?: string;
  review?: "applied" | "not-applied";
};

export interface Checkpoint {
  type: "checkpoint";
  id: string;
  name: string;
  head?: string;
}
export interface Restore {
  type: "restore";
  id: string;
  command: string;
  groups: string[];
}
type Entry =
  | { type: "prepared"; record: ChangeRecord }
  | { type: "reserved"; changeId: string; receipt: Receipt }
  | { type: "committed" | "applied" | "aborted" | "uncertain"; changeId: string }
  | { type: "reviewed"; changeId: string; review: "applied" | "not-applied" }
  | Checkpoint
  | Restore
  | { type: "restored"; id: string }
  | { type: "external"; runId: string; description: string };

function stateError(message = "变更日志或备份不可用，已停止写入"): never {
  throw new ChangeError("STATE_ERROR", message);
}

function durableWrite(path: string, data: string, flags: "ax" | "a" | "wx") {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) stateError();
  const fd = openSync(path, flags, 0o600);
  try {
    writeFileSync(fd, data, "utf8");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function within(base: string, path: string) {
  const rel = relative(base, path);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
}

/** One independent, append-only log per session. Blobs never enter session messages. */
export class Journal {
  private readonly dir?: string;
  private readonly memory = new Map<string, string>();
  private entries: Entry[] = [];
  constructor(
    root: string,
    private readonly rootIdentity: string,
    private readonly sessionId: string,
    storageDir?: string,
  ) {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(sessionId)) stateError("会话 ID 不合法");
    if (storageDir) {
      let ancestor = resolve(storageDir);
      while (!lstatSync(ancestor, { throwIfNoEntry: false })) {
        if (dirname(ancestor) === ancestor) stateError();
        ancestor = dirname(ancestor);
      }
      this.dir = resolve(
        realpathSync.native(ancestor),
        relative(ancestor, storageDir),
        "sessions",
        sessionId,
        "changes",
      );
      if (within(root, this.dir)) stateError("请在工作区外设置会话备份目录");
    }
  }

  get persistent() {
    return Boolean(this.dir);
  }
  get sequence() {
    return this.entries.length;
  }

  // Never follow a user-replaced backup directory or hard-linked journal.
  private checkPath(path: string) {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (
      stat &&
      (stat.isSymbolicLink() ||
        realpathSync.native(path) !== path ||
        (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1)))
    )
      stateError();
    return stat;
  }

  private init() {
    if (!this.dir) return;
    const blobs = join(this.dir, "blobs");
    let ancestor = blobs;
    while (!this.checkPath(ancestor)) {
      if (dirname(ancestor) === ancestor) stateError();
      ancestor = dirname(ancestor);
    }
    mkdirSync(blobs, { recursive: true, mode: 0o700 });
    this.checkPath(blobs);
  }

  load() {
    if (!this.dir) return;
    const file = join(this.dir, "journal.jsonl");
    try {
      if (!this.checkPath(file)) {
        if (this.sequence) stateError("变更历史已丢失，请人工核对");
        return;
      }
      const text = readFileSync(file, "utf8");
      const lines = text.split("\n");
      if (lines.pop() !== "" || lines.length < this.sequence)
        stateError("变更日志被截断，请人工核对");
      this.entries = lines.map((line, index) => {
        const { checksum, ...entry } = JSON.parse(line);
        if (
          entry.seq !== index + 1 ||
          entry.rootIdentity !== this.rootIdentity ||
          entry.sessionId !== this.sessionId ||
          digest(JSON.stringify(entry)) !== checksum
        )
          stateError("变更历史归属或校验异常，请人工核对");
        return entry.event;
      });
    } catch (error) {
      if (error instanceof ChangeError) throw error;
      stateError();
    }
  }

  append(event: Entry) {
    if (this.dir) {
      const data = {
        seq: this.sequence + 1,
        sessionId: this.sessionId,
        rootIdentity: this.rootIdentity,
        at: new Date().toISOString(),
        event,
      };
      try {
        this.init();
        const file = join(this.dir, "journal.jsonl");
        if (this.checkPath(file) === undefined && this.sequence) stateError();
        durableWrite(
          file,
          `${JSON.stringify({ ...data, checksum: digest(JSON.stringify(data)) })}\n`,
          "a",
        );
      } catch {
        stateError();
      }
    }
    this.entries.push(event);
  }

  backup(version: FileVersion, content?: string) {
    if (!version.exists) return;
    if (content === undefined || digest(content) !== version.digest) stateError();
    if (this.dir) {
      try {
        this.init();
        const path = join(this.dir, "blobs", version.blobId);
        if (!this.checkPath(path)) durableWrite(path, content, "wx");
      } catch {
        stateError();
      }
    } else this.memory.set(version.blobId, content);
    this.read(version);
  }

  read(version: FileVersion): string | undefined {
    if (!version.exists) return;
    if (!/^[0-9a-f]{64}$/.test(version.blobId) || version.blobId !== version.digest) stateError();
    try {
      let content: string | undefined;
      if (this.dir) {
        const path = join(this.dir, "blobs", version.blobId);
        if (this.checkPath(path)?.size !== version.size) stateError();
        content = readFileSync(path, "utf8");
      } else content = this.memory.get(version.blobId);
      if (content === undefined || containsSecret(content) || digest(content) !== version.digest)
        stateError();
      return content;
    } catch {
      stateError("变更备份缺失、受保护或已损坏，停止恢复");
    }
  }

  history() {
    const records = new Map<string, ChangeRecord>();
    const groups: string[] = [];
    const marks: Checkpoint[] = [];
    const external: { runId: string; description: string }[] = [];
    let restore: Restore | undefined;
    for (const entry of this.entries) {
      switch (entry.type) {
        case "prepared":
          records.set(entry.record.changeId, { ...entry.record });
          break;
        case "checkpoint":
          marks.push(entry);
          break;
        case "external":
          external.push(entry);
          break;
        case "restore":
          restore = entry;
          break;
        case "restored": {
          if (!restore || restore.id !== entry.id) stateError();
          // Recreating a deleted file gives it a new file ID. Only rebind a previous
          // version if the chain actually connects, including the original file ID.
          groups.splice(groups.length - restore.groups.length);
          const prior = new Map<string, ChangeRecord>();
          const first = new Map<string, ChangeRecord>();
          for (const record of records.values()) {
            if (record.phase !== "applied") continue;
            const path = record.relativePath;
            if (record.compensates === restore.id) {
              const earlier = prior.get(path);
              if (
                earlier?.receipt &&
                record.receipt &&
                first.has(path) &&
                earlier.receipt.afterIdentity === first.get(path)?.beforeIdentity &&
                earlier.receipt.parentIdentity === first.get(path)?.parentIdentity &&
                sameVersion(earlier.after, record.after)
              ) {
                earlier.receipt = {
                  ...earlier.receipt,
                  afterIdentity: record.receipt.afterIdentity,
                };
              }
            } else if (!record.compensates) {
              if (groups.includes(record.groupId)) prior.set(path, record);
              if (restore.groups.includes(record.groupId) && !first.has(path))
                first.set(path, record);
            }
          }
          restore = undefined;
          break;
        }
        default: {
          const record = records.get(entry.changeId);
          if (!record) stateError();
          if (entry.type === "reserved") record.receipt = entry.receipt;
          else if (entry.type === "committed") record.committed = true;
          else if (entry.type === "reviewed") record.review = entry.review;
          else record.phase = entry.type;
          if (entry.type === "applied" && !record.compensates && groups.at(-1) !== record.groupId)
            groups.push(record.groupId);
        }
      }
    }
    return { records: [...records.values()], marks, groups, restore, external };
  }

  /** A named pipe is exclusive and released by Windows even when the writer crashes. */
  async locked<T>(fn: () => Promise<T>): Promise<T> {
    const name = `code-agent-write-${digest(this.rootIdentity).slice(0, 32)}`;
    const address = process.platform === "win32" ? `\\\\.\\pipe\\${name}` : join(tmpdir(), name);
    const server = createServer((socket) => socket.destroy());
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen({ path: address, exclusive: true }, () => resolve());
    }).catch(() => conflict("无法取得工作区写锁，请稍后重试"));
    try {
      this.load();
      return await fn();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
}
