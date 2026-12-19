import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { WorkspaceFS } from "../sandbox/workspace.js";

export interface WorkspaceTrust {
  root: string;
  trusted: boolean;
  identity: string;
  projectPath?: string;
  digest: string;
}

const trustedRoots = new Map<string, string>();

function inspect(cwd: string, includeAgents: boolean): WorkspaceTrust {
  const fs = new WorkspaceFS(cwd);
  const { root } = fs;
  const stat = lstatSync(root, { bigint: true });
  const identity = createHash("sha256")
    .update([root, stat.dev, stat.ino, stat.birthtimeNs].join("\0"))
    .digest("hex");
  const hash = createHash("sha256").update(identity).update(`\0${fs.cwd}`);
  const projectPath = join(fs.cwd, ".code-agent.jsonc");
  if (existsSync(projectPath)) hash.update(fs.read(projectPath, "config"));
  if (includeAgents) {
    const agents = join(fs.cwd, ".code-agent", "agents");
    if (existsSync(agents)) {
      const files = readdirSync(fs.check(agents, "agents"))
        .filter((name) => /\.md$/i.test(name))
        .sort();
      for (const name of files)
        hash.update(`\0${name}\0`).update(fs.read(join(agents, name), "agents"));
    }
  }
  const digest = hash.digest("hex");
  return {
    root,
    trusted: trustedRoots.get(root) === digest,
    identity,
    projectPath: existsSync(projectPath) ? projectPath : undefined,
    digest,
  };
}

/** Trust is process-local. A changed checkout or project launch configuration needs a new decision. */
export function resolveTrust(cwd = process.cwd()): WorkspaceTrust {
  const root = new WorkspaceFS(cwd).root;
  try {
    const state = inspect(cwd, trustedRoots.has(root));
    if (!state.trusted) trustedRoots.delete(root);
    return state;
  } catch {
    trustedRoots.delete(root);
    return { root, trusted: false, identity: "", digest: "" };
  }
}

export function trustWorkspace(absoluteRoot: string, cwd = process.cwd()): WorkspaceTrust {
  const state = inspect(cwd, true);
  if (
    !isAbsolute(absoluteRoot) ||
    lstatSync(absoluteRoot).isSymbolicLink() ||
    realpathSync.native(absoluteRoot) !== state.root
  ) {
    throw new Error("--trust-workspace 必须指定当前工作区真实根目录的绝对路径");
  }
  trustedRoots.set(state.root, state.digest);
  return { ...state, trusted: true };
}

export function revokeTrust(cwd = process.cwd()): void {
  trustedRoots.delete(new WorkspaceFS(cwd).root);
}
