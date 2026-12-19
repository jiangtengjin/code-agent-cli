// Run via verify-package.ps1. This test is bundled separately from the package under test.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fakeKey, offlineCLI } from "./offline-cli.js";

const installed = resolve(process.argv[2]);
const fixture = await offlineCLI(installed);
const { cwd, storePath, prompt, trust, replies, run, requests, dispose } = fixture;
try {
  replies.push({ content: "离线任务完成" }, { status: 503, content: "服务不可用" });
  const ok = await run(prompt);
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(ok.stdout.trim(), "离线任务完成");
  console.log("PASS --prompt 0 · 仅一次最终正文");
  const error = await run(prompt);
  assert.equal(error.code, 3, error.stderr);
  assert.equal(error.stdout, "");
  assert.match(error.stderr, /\[MODEL_ERROR\].*503/);
  console.log("PASS HTTP 503 · 退出 3 · stdout 为空");

  // Wait for the descendant's ready marker before the parent leaves the Job.
  const verify = join(cwd, "verify.cjs");
  const sentinel = join(cwd, "copy-only");
  await writeFile(
    verify,
    [
      "const fs=require('node:fs');",
      "const {spawn}=require('node:child_process');",
      "if(!fs.readFileSync('login.ts','utf8').includes('1000'))process.exit(9);",
      `if(fs.existsSync(${JSON.stringify(join(cwd, "login.ts"))}))process.exit(10);`,
      "fs.writeFileSync('copy-only','written inside sandbox');",
      "const script=\"require('node:fs').writeFileSync('started',String(process.pid));setInterval(()=>{},1000)\";",
      "const child=spawn(process.execPath,['-e',script],{stdio:'inherit'});",
      "child.unref();",
      "const stop=setTimeout(()=>process.exit(12),4000);",
      "const poll=setInterval(()=>{",
      "  if(!fs.existsSync('started')||fs.readFileSync('started','utf8')!==String(child.pid))return;",
      "  console.log('descendant='+child.pid);clearInterval(poll);clearTimeout(stop);",
      "},20);",
    ].join("\n"),
  );
  const args = [...prompt, ...trust, "--verify", "node verify.cjs", "--yolo"];
  replies.push({ content: "验证完成" }, { content: "不能覆盖验证失败" });
  const verified = await run(args);
  assert.equal(verified.code, 0, verified.stderr);
  assert.equal(verified.stdout.trim(), "验证完成");
  assert.equal(existsSync(sentinel), false);
  const entries = await readdir(join(storePath, "sessions"));
  const sessions = await Promise.all(
    entries.map(async (id) =>
      JSON.parse(await readFile(join(storePath, "sessions", id, "state.json"), "utf8")),
    ),
  );
  const passed = sessions.find((item) => item.lastRun?.verification === "passed");
  assert.ok(passed, "缺少验证记录");
  const proof = passed.lastRun.diagnostics.find((item: { code: string }) => item.code === "VERIFY");
  const pid = Number(proof.message.match(/descendant=(\d+)/)?.[1]);
  assert.ok(Number.isSafeInteger(pid) && pid > 0, "验证进程未返回子进程 ID");
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  console.log(`PASS 受限验证退出 0 · 原仓库不可读 · 副本写入未回流 · 子进程 ${pid} 已回收`);

  await writeFile(verify, "process.exitCode=11");
  const rejected = await run(args);
  assert.equal(rejected.code, 7, rejected.stderr);
  assert.equal(rejected.stdout, "");
  assert.match(rejected.stderr, /\[VERIFY_FAILED\]/);
  assert.equal(requests.length, 4);
  assert.deepEqual(
    (await readdir(dirname(cwd))).filter((name) => name.startsWith("code-agent-job-")),
    [],
  );
  for (const result of [ok, error, verified, rejected]) {
    assert.equal((result.stdout + result.stderr).includes(fakeKey), false);
    assert.equal((result.stdout + result.stderr).includes("\x1b"), false);
  }
  console.log("PASS 受限验证非零退出返回 7 · 回环请求 4 次 · 无残留任务目录");
} finally {
  await dispose();
}
assert.equal(existsSync(dirname(cwd)), false);
