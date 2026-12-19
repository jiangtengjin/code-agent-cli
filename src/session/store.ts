import { randomUUID } from "node:crypto";
import {
  appendFile,
  mkdir,
  readFile,
  readdir,
  rename,
  truncate,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import type { SessionEvent, SessionState, SessionSummary } from "../types/session.js";
import { redact, redactText } from "../utils/redact.js";
import { lock, recover, replay } from "./recovery.js";
import { createSessionState, createSessionSummary } from "./runtime.js";

type SessionMeta = {
  mode?: SessionState["mode"];
  title?: string;
  id: string;
  kind: SessionState["kind"];
  workspaceKey: string;
  workspacePath: string;
  createdAt: string;
  parentSessionId?: string;
};

type ListSessionsOptions = {
  workspaceKey?: string;
  kind?: SessionState["kind"];
  includeArchived?: boolean;
};

type FindSessionOptions = {
  workspaceKey?: string;
  kind?: SessionState["kind"];
  includeAllWorkspaces?: boolean;
  includeArchived?: boolean;
};

async function ensureDir(dirPath: string): Promise<void> {
  await mkdir(dirPath, { recursive: true, mode: 0o700 });
}

async function writeJsonAtomic(filePath: string, value: unknown): Promise<void> {
  await ensureDir(dirname(filePath));
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  await writeFile(tempPath, JSON.stringify(value, null, 2), {
    flag: "wx",
    mode: 0o600,
    flush: true,
  });
  await rename(tempPath, filePath);
}

function sortSessionsDescending(summaries: SessionSummary[]): SessionSummary[] {
  return [...summaries].sort((left, right) => {
    if (left.lastActiveAt === right.lastActiveAt) {
      return left.createdAt < right.createdAt ? 1 : -1;
    }
    return left.lastActiveAt < right.lastActiveAt ? 1 : -1;
  });
}

export class SessionStore {
  constructor(private readonly rootPath: string) {}

  private seq = new Map<string, number>();

  async checkVersion(state: SessionState) {
    const log = await this.readLog(state.sessionId);
    if (log.damaged || (state.lastSeq !== undefined && state.lastSeq !== log.events.length))
      throw new Error("会话已变化，请重新载入");
    this.seq.delete(state.sessionId);
  }
  async acquire(id: string) {
    await ensureDir(this.getSessionDir(id));
    return lock(join(this.getSessionDir(id), "writer.lock"));
  }

  private async readLog(id: string) {
    const path = this.getTranscriptPath(id);
    const content = await readFile(path, "utf8").catch((error) => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    const events: SessionEvent[] = [];
    const lines = content.split("\n");
    let tail: string | undefined;
    let firstSequenced: number | undefined;
    let damaged = false;
    for (const [i, line] of lines.entries()) {
      if (!line.trim()) continue;
      try {
        const event: SessionEvent = JSON.parse(line);
        if ((event.seq !== undefined && event.seq !== events.length + 1) || !event.type) {
          damaged = true;
          break;
        }
        if (event.seq !== undefined) firstSequenced ??= events.length;
        else if (firstSequenced !== undefined) {
          damaged = true;
          break;
        }
        event.seq = events.length + 1;
        events.push(event);
      } catch {
        if (i === lines.length - 1) tail = line;
        else damaged = true;
        break;
      }
    }
    return { content, events, tail, damaged, firstSequenced: firstSequenced ?? events.length };
  }

  private async begin(id: string) {
    const seq = this.seq.get(id);
    if (seq !== undefined) return seq;
    const { content, events, tail, damaged } = await this.readLog(id);
    if (damaged) throw new Error("会话日志不连续，已限制为只读");
    const previous = await this.snapshot(id);
    if (previous?.schemaVersion && previous.schemaVersion > 2) throw new Error("较新版本会话只读");
    const path = this.getTranscriptPath(id);
    if (tail) {
      // Truncated JSON may contain a partial credential with no recognizable boundary.
      const evidence = JSON.stringify({ reason: "truncated", bytes: Buffer.byteLength(tail) });
      await writeFile(`${path}.${randomUUID()}.partial`, evidence, {
        mode: 0o600,
        flag: "wx",
        flush: true,
      });
      await truncate(path, Buffer.byteLength(content.slice(0, -tail.length)));
    } else if (content && !content.endsWith("\n")) await appendFile(path, "\n");
    if (previous && !previous.schemaVersion) {
      const backup = redactText(await readFile(this.getStatePath(id), "utf8"));
      if (JSON.parse(backup).sessionId !== id) throw new Error("旧会话备份校验失败");
      await writeFile(join(this.getSessionDir(id), "state.v1.json"), backup, {
        mode: 0o600,
        flag: "wx",
        flush: true,
      }).catch((err) => {
        if (err.code !== "EEXIST") throw err;
      });
    }
    this.seq.set(id, events.length);
    return events.length;
  }

  private async snapshot(id: string): Promise<SessionState | undefined> {
    try {
      const state = JSON.parse(await readFile(this.getStatePath(id), "utf8"));
      if (state?.sessionId === id && Array.isArray(state.messages)) return state;
    } catch (error) {
      if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT")
        throw error;
    }
  }

  async saveSession(input: SessionState): Promise<void> {
    const state = redact(input);
    if (state.readOnly || (state.schemaVersion ?? 1) > 2) throw new Error("只读会话");
    const id = state.sessionId;
    await ensureDir(this.getSessionDir(id));
    state.lastSeq = await this.begin(id);
    state.schemaVersion = 2;
    input.schemaVersion = 2;
    input.lastSeq = state.lastSeq;
    const summary = createSessionSummary(state);
    await writeJsonAtomic(this.getMetaPath(id), {
      ...summary,
      latestAssistantPreview: undefined,
      latestUserPreview: undefined,
    });
    await writeJsonAtomic(this.getStatePath(id), state);
    const unlock = await lock(join(this.rootPath, "index.lock"), 200);
    try {
      const index = await this.loadIndex();
      await writeJsonAtomic(
        this.getIndexPath(),
        sortSessionsDescending([...index.filter((entry) => entry.id !== id), summary]),
      );
    } finally {
      await unlock();
    }
  }

  async appendEvent(id: string, event: SessionEvent) {
    await ensureDir(this.getSessionDir(id));
    const seq = (await this.begin(id)) + 1;
    await appendFile(this.getTranscriptPath(id), `${JSON.stringify(redact({ ...event, seq }))}\n`, {
      flush: true,
      mode: 0o600,
    });
    this.seq.set(id, seq);
  }

  async loadSession(id: string): Promise<SessionState | undefined> {
    const [snapshot, log] = await Promise.all([this.snapshot(id), this.readLog(id)]);
    let state = snapshot;
    if (!state) {
      const meta = await this.loadMeta(id);
      const summary = await this.getSummary(id);
      if (!meta && !summary) return;
      state = createSessionState({
        sessionId: id,
        kind: meta?.kind ?? summary?.kind ?? "interactive",
        mode: summary?.mode ?? meta?.mode ?? "normal",
        workspaceKey: meta?.workspaceKey ?? summary?.workspaceKey ?? "",
        workspacePath: meta?.workspacePath ?? summary?.workspacePath ?? "",
        now: meta?.createdAt ?? summary?.createdAt,
        title: summary?.title ?? meta?.title,
        parentSessionId: meta?.parentSessionId,
      });
      state.status = summary?.status ?? "idle";
    }
    const offset = snapshot ? (snapshot.lastSeq ?? log.firstSequenced) : 0;
    if (log.damaged || offset > log.events.length) state.readOnly = "会话日志不连续，需人工核对";
    if ((state.schemaVersion ?? 1) > 2) state.readOnly = "会话版本过高";
    if (!state.readOnly) {
      for (const event of log.events.slice(Math.max(offset, 0))) replay(state, event);
    }
    state.lastSeq = log.events.length;
    return recover(state);
  }

  async getSummary(sessionId: string): Promise<SessionSummary | undefined> {
    const index = await this.loadIndex();
    return index.find((summary) => summary.id === sessionId);
  }

  async listSessions(options: ListSessionsOptions = {}): Promise<SessionSummary[]> {
    const index = await this.loadIndex();

    return sortSessionsDescending(
      index.filter((summary) => {
        if (!options.includeArchived && summary.status === "archived") {
          return false;
        }
        if (options.workspaceKey && summary.workspaceKey !== options.workspaceKey) {
          return false;
        }
        if (options.kind && summary.kind !== options.kind) {
          return false;
        }
        return true;
      }),
    );
  }

  async findLatestSession(options: FindSessionOptions = {}): Promise<SessionSummary | undefined> {
    const sessions = await this.listSessions({
      workspaceKey: options.includeAllWorkspaces ? undefined : options.workspaceKey,
      kind: options.kind,
      includeArchived: options.includeArchived,
    });

    return sessions[0];
  }

  async findSessionByQuery(
    query: string,
    options: FindSessionOptions = {},
  ): Promise<SessionSummary | undefined> {
    const normalizedQuery = query.trim().toLowerCase();
    if (!normalizedQuery) {
      return undefined;
    }

    const prompt = await this.getSummary(normalizedQuery);
    if (
      prompt?.kind === "prompt" &&
      prompt.workspaceKey === options.workspaceKey &&
      prompt.status !== "archived"
    )
      return prompt;
    const sessions = await this.listSessions({
      workspaceKey: options.includeAllWorkspaces ? undefined : options.workspaceKey,
      kind: options.kind,
      includeArchived: options.includeArchived,
    });
    const exactMatch = sessions.find(
      (session) =>
        session.id.toLowerCase() === normalizedQuery ||
        session.title.toLowerCase() === normalizedQuery,
    );
    if (exactMatch) {
      return exactMatch;
    }

    return sessions.find(
      (session) =>
        session.id.toLowerCase().startsWith(normalizedQuery) ||
        session.title.toLowerCase().startsWith(normalizedQuery),
    );
  }

  async setArchiveState(sessionId: string, archived: boolean, now: string): Promise<void> {
    const state = await this.loadSession(sessionId);
    if (!state) {
      throw new Error(`Session not found: ${sessionId}`);
    }

    state.status = archived ? "archived" : "idle";
    state.archivedAt = archived ? now : undefined;
    state.updatedAt = now;
    state.lastActiveAt = now;

    await this.saveSession(state);
  }

  private async loadIndex(): Promise<SessionSummary[]> {
    try {
      const content = await readFile(this.getIndexPath(), "utf8");
      const values = JSON.parse(content);
      if (Array.isArray(values) && values.every((item) => typeof item.id === "string"))
        return redact(values);
      throw new Error("索引错误");
    } catch {
      const all: SessionSummary[] = [];
      for (const id of await readdir(this.getSessionsRoot()).catch(() => [])) {
        if (!/^[a-zA-Z0-9_-]+$/.test(id)) continue;
        const state = await this.snapshot(id);
        if (state) all.push(createSessionSummary(state));
        else {
          const meta = await this.loadMeta(id);
          if (meta?.title) all.push(meta as SessionSummary);
        }
      }
      return redact(all);
    }
  }

  private async loadMeta(sessionId: string): Promise<SessionMeta | undefined> {
    try {
      const content = await readFile(this.getMetaPath(sessionId), "utf8");
      return JSON.parse(content) as SessionMeta;
    } catch {
      return undefined;
    }
  }

  private getIndexPath(): string {
    return join(this.rootPath, "index.json");
  }

  private getSessionsRoot(): string {
    return join(this.rootPath, "sessions");
  }

  private getSessionDir(sessionId: string): string {
    if (!/^[a-zA-Z0-9_-]+$/.test(sessionId)) throw new Error("非法会话编号");
    return join(this.getSessionsRoot(), sessionId);
  }

  private getMetaPath(sessionId: string): string {
    return join(this.getSessionDir(sessionId), "meta.json");
  }

  private getStatePath(sessionId: string): string {
    return join(this.getSessionDir(sessionId), "state.json");
  }

  private getTranscriptPath(sessionId: string): string {
    return join(this.getSessionDir(sessionId), "transcript.jsonl");
  }
}
