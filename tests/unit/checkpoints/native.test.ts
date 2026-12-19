import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { commitVersion } from "../../../src/checkpoints/native.js";
import { propose, snapshot } from "../../../src/checkpoints/preview.js";
import { WorkspaceFS } from "../../../src/sandbox/workspace.js";

describe.runIf(process.platform === "win32")("NTFS transaction", () => {
  it("prevents a simultaneous overwrite and rolls back on a failed journal flush", async () => {
    const root = await mkdtemp(join(tmpdir(), "写入 事务 "));
    const path = join(root, "正文.txt");
    try {
      await writeFile(path, "原始");
      const workspace = new WorkspaceFS(root);
      const candidate = propose(snapshot(workspace, path), "write_file", { content: "改写" });
      await expect(
        commitVersion(root, candidate, [], async () => {
          await expect(writeFile(path, "external")).rejects.toThrow();
          throw new Error("flush failed");
        }),
      ).rejects.toThrow("flush failed");
      expect(await readFile(path, "utf8")).toEqual("原始");
      const proof = await commitVersion(root, candidate, [], async () => {});
      expect(proof.afterIdentity).toEqual(snapshot(workspace, path).beforeIdentity);
      expect(await readFile(path, "utf8")).toEqual("改写");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 15000);
  it("can transactionally create and remove missing directories", async () => {
    const root = await mkdtemp(join(tmpdir(), "事务 "));
    const path = join(root, "子", "新", "正文.txt");
    try {
      const workspace = new WorkspaceFS(root);
      const candidate = propose(snapshot(workspace, path), "create_file", { content: "hello" });
      const proof = await commitVersion(root, candidate, [], async () => {});
      expect(await readFile(path, "utf8")).toEqual("hello");
      const current = snapshot(workspace, path);
      expect(proof.afterIdentity).toEqual(current.beforeIdentity);
      await commitVersion(
        root,
        propose(current, "delete_file", {}),
        Object.values(proof.createdDirs),
        async () => {},
      );
      expect(snapshot(workspace, path).missingDirs).toEqual(["子", "子/新"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 15000);
});
