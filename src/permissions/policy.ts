import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { WorkspaceFS, verifyPattern } from "../sandbox/workspace.js";
import { redactText } from "../utils/redact.js";
import { resolveTrust } from "./trust.js";

const reads = new Set(["read_file", "list_dir", "glob_search", "grep_search"]);
const writes = new Set([
  "write_file",
  "create_file",
  "edit_file",
  "delete_file",
  "undo",
  "restore",
  "init",
]);
const grantSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  target: z.string(),
  scope: z.enum(["session", "persistent"]),
  binding: z.string().regex(/^[a-f0-9]{64}$/),
  workspace: z.string().regex(/^[a-f0-9]{64}$/),
});
type Grant = z.infer<typeof grantSchema>;
// 每个交互控制器独立持有许可，未绑定会话的任务只读取持久许可。
export class PermissionScope {
  readonly grants = new Map<string, Grant>();
}

export function canGrantPermission(name: string): boolean {
  return (
    ["write_file", "create_file", "edit_file", "delete_file", "run_terminal"].includes(name) ||
    (name.startsWith("mcp_") && name !== "mcp_start")
  );
}

function storePath(): string {
  return join(homedir(), ".config", "code-agent", "permissions.json");
}

function stored(): Grant[] {
  if (!existsSync(storePath())) return [];
  return z
    .array(grantSchema.extend({ scope: z.literal("persistent") }))
    .parse(JSON.parse(readFileSync(storePath(), "utf8")));
}

function save(items: Grant[]): void {
  const path = storePath();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify(items, null, 2), { flag: "wx", mode: 0o600 });
  renameSync(tmp, path);
}

type Args = Record<string, unknown>;
type Decision = "allow" | "ask" | "deny";

function binding(
  name: string,
  args: Args,
  cwd: string,
): Pick<Grant, "binding" | "target" | "workspace"> {
  const trust = resolveTrust(cwd);
  if (!trust.trusted) throw new Error("工作区未信任");
  const fs = new WorkspaceFS(cwd);
  const path = String(args.path ?? args.cwd ?? ".");
  let target = fs.check(path, writes.has(name) ? "write" : "read");
  if (name === "run_terminal") target += ` ${String(args.command)}`;
  if (name.startsWith("mcp_")) target = name;
  const value = JSON.stringify([trust.digest, fs.cwd, name, target, args]);
  return {
    workspace: trust.identity,
    binding: createHash("sha256").update(value).digest("hex"),
    target: redactText(target),
  };
}

export function evaluateTool(
  name: string,
  options: {
    mode?: string;
    child?: boolean;
    trusted?: boolean;
    cwd?: string;
    args?: Args;
    permissions?: PermissionScope;
  } = {},
): Decision {
  const { child, mode, cwd = process.cwd(), args } = options;
  const trusted = options.trusted ?? resolveTrust(cwd).trusted;
  if (reads.has(name)) {
    if (args) {
      try {
        const workspace = new WorkspaceFS(cwd);
        if (name === "glob_search") verifyPattern(String(args.pattern));
        if (name === "grep_search" && args.include) verifyPattern(String(args.include));
        workspace.check(String(args.path ?? "."));
      } catch (error) {
        if ((error as { code?: string }).code !== "TOOL_ERROR") return "deny";
      }
    }
    return trusted ? "allow" : "ask";
  }
  if (child) return "deny";
  if (name === "spawn_agent") return mode === "edit" ? "deny" : "allow";
  if (!trusted) return "deny";
  if (
    !writes.has(name) &&
    (mode === "edit" || (name !== "run_terminal" && !name.startsWith("mcp_")))
  )
    return "deny";
  if (!args || !canGrantPermission(name)) return "ask";
  try {
    const key = binding(name, args, cwd);
    return [...(options.permissions?.grants.values() ?? []), ...stored()].some(
      (grant) =>
        grant.name === name && grant.binding === key.binding && grant.workspace === key.workspace,
    )
      ? "allow"
      : "ask";
  } catch {
    return "deny";
  }
}

export function grantPermission(
  name: string,
  args: Args,
  scope: Grant["scope"],
  cwd = process.cwd(),
  permissions?: PermissionScope,
): string {
  if (evaluateTool(name, { args, cwd, permissions }) === "deny" || !canGrantPermission(name)) {
    throw new Error("此操作不能预授权");
  }
  const grant: Grant = { id: randomUUID(), name, scope, ...binding(name, args, cwd) };
  if (scope === "session") {
    if (!permissions) throw new Error("临时许可需要活动会话");
    permissions.grants.set(grant.id, grant);
  } else save([...stored(), grant]);
  return grant.id;
}

export function listPermissions(cwd = process.cwd(), permissions?: PermissionScope): Grant[] {
  const { identity } = resolveTrust(cwd);
  return [...(permissions?.grants.values() ?? []), ...stored()].filter(
    (grant) => grant.workspace === identity,
  );
}

export function revokePermission(
  id: string,
  cwd = process.cwd(),
  permissions?: PermissionScope,
): boolean {
  if (!listPermissions(cwd, permissions).some((grant) => grant.id === id)) return false;
  if (!permissions?.grants.delete(id)) save(stored().filter((grant) => grant.id !== id));
  return true;
}
