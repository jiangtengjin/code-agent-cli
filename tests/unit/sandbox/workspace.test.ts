import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PermissionScope,
  evaluateTool,
  grantPermission,
  listPermissions,
  revokePermission,
} from "../../../src/permissions/policy.js";
import { resolveTrust, revokeTrust, trustWorkspace } from "../../../src/permissions/trust.js";
import { WorkspaceFS } from "../../../src/sandbox/workspace.js";
import { globSearchTool, grepSearchTool } from "../../../src/tools/built-in/search.js";
import { redact, redactText, registerSecret } from "../../../src/utils/redact.js";

describe("工作区信任与文件边界", () => {
  let base: string;
  let root: string;
  beforeEach(() => {
    base = realpathSync.native(mkdtempSync(join(tmpdir(), "sandbox-")));
    root = join(base, "工程 A");
    mkdirSync(join(root, ".git"), { recursive: true });
    vi.spyOn(process, "cwd").mockReturnValue(root);
    vi.stubEnv("HOME", base);
    vi.stubEnv("USERPROFILE", base);
    writeFileSync(join(root, "readme.txt"), "hello");
  });
  afterEach(() => {
    revokeTrust();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(base, { recursive: true, force: true });
  });
  it("拒绝错误根、配置变化和目录重建后的旧信任", () => {
    expect(() => trustWorkspace(".")).toThrow();
    expect(() => trustWorkspace(base)).toThrow();
    expect(resolveTrust().trusted).toBe(false);
    trustWorkspace(root);
    expect(resolveTrust().trusted).toBe(true);
    writeFileSync(join(root, ".code-agent.jsonc"), "{}");
    expect(resolveTrust().trusted).toBe(false);
    trustWorkspace(root);
    rmSync(root, { recursive: true });
    mkdirSync(root);
    expect(resolveTrust().trusted).toBe(false);
  });
  it("执行前的硬限制优先于授权，授权绑定参数并可撤销", () => {
    expect(evaluateTool("read_file")).toBe("ask");
    expect(evaluateTool("write_file")).toBe("deny");
    trustWorkspace(root);
    const args = { path: "readme.txt", content: "updated" };
    expect(evaluateTool("unknown")).toBe("deny");
    expect(evaluateTool("mcp_write", { mode: "edit" })).toBe("deny");
    expect(evaluateTool("run_terminal", { child: true })).toBe("deny");
    expect(evaluateTool("read_file", { child: true })).toBe("allow");
    expect(evaluateTool("write_file", { args })).toBe("ask");
    const permissions = new PermissionScope();
    grantPermission("write_file", args, "session", root, permissions);
    expect(evaluateTool("write_file", { args, permissions })).toBe("allow");
    expect(evaluateTool("write_file", { args })).toBe("ask");
    expect(evaluateTool("write_file", { args, permissions, child: true })).toBe("deny");
    expect(evaluateTool("write_file", { permissions, args: { ...args, content: "new" } })).toBe(
      "ask",
    );
    permissions.grants.clear();
    expect(evaluateTool("write_file", { args, permissions })).toBe("ask");
    expect(evaluateTool("write_file", { args })).toBe("ask");
    const id = grantPermission("write_file", args, "persistent");
    expect(listPermissions()).toHaveLength(1);
    expect(evaluateTool("write_file", { args })).toBe("allow");
    expect(revokePermission(id)).toBe(true);
    expect(evaluateTool("write_file", { args })).toBe("ask");
  });
  it("拒绝敏感文件、越界、硬链接、junction 和设备名", () => {
    const fs = new WorkspaceFS();
    for (const name of [
      ".env.local",
      "a/.git/config",
      "../outside",
      "C:README",
      "x:y",
      "file.key",
      "AGENTS.md",
      "dir/con.txt",
      "//host/share",
    ]) {
      expect(() => fs.check(name, "write"), name).toThrow();
    }
    linkSync(join(root, "readme.txt"), join(root, "alias.txt"));
    expect(() => fs.read("readme.txt")).toThrow();
    symlinkSync(base, join(root, "link"), "junction");
    expect(() => fs.check("link/test", "write")).toThrow();
    expect(fs.check("src/config.json", "write")).toBe(join(root, "src/config.json"));
    expect(fs.check("src/.code-agent/rules/auth.md", "rules")).toBe(
      join(root, "src/.code-agent/rules/auth.md"),
    );
  });

  it("普通缺失路径和策略拒绝原因不同，中文 OSC 不泄露", () => {
    const workspace = new WorkspaceFS();
    expect(() => workspace.check("missing.ts")).toThrow(
      expect.objectContaining({ code: "TOOL_ERROR" }),
    );
    expect(() => workspace.check(".env.local")).toThrow(
      expect.objectContaining({ code: "POLICY_DENIED" }),
    );
    expect(redactText("\x1b]0;标题\x07\x1b[31m测试\x1b[0m\x1b]8;;隐私\x1b\\结果")).toBe("测试结果");
  });
  it("遍历前过滤受保护目标，搜索不泄露名称、内容及真实密钥", async () => {
    const secret = "unique-fake-credential-2894";
    registerSecret(secret);
    for (const name of [".env", ".aws", "credentials.json", "notes.txt"])
      writeFileSync(join(root, name), `hello ${secret}`);
    expect((await globSearchTool.execute({ pattern: "**/*" })).data).toEqual({
      count: 1,
      files: [join(root, "readme.txt")],
    });
    expect((await grepSearchTool.execute({ pattern: "hello" })).data).toMatchObject({ count: 1 });
    expect((await grepSearchTool.execute({ pattern: "hello", include: "../*" })).success).toBe(
      false,
    );
    expect((await globSearchTool.execute({ pattern: "../*" })).success).toBe(false);
    expect(
      JSON.stringify(
        redact({ secret, env: { KEY: "opaque" }, nested: [{ content: `\x1b[31m${secret}` }] }),
      ),
    ).not.toMatch(/opaque|unique|31m/);
  });
});
