import { relative } from "node:path";
import { setImmediate as yieldToInput } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import micromatch from "micromatch";
import { WorkspaceFS, verifyPattern } from "../sandbox/workspace.js";

interface GrepOptions {
  cwd: string;
  launchDirectory?: string;
  include?: string;
  ignoreCase?: boolean;
  maxResults?: number;
  signal?: AbortSignal;
}

interface GrepResult {
  file: string;
  line: number;
  content: string;
}

// The worker receives verified content only. Never interpolate a model pattern into code.
const matcherSource = String.raw`
const {parentPort,workerData}=require("node:worker_threads");
const expression=new RegExp(workerData.source,workerData.flags);
parentPort.on("message",({text,limit})=>{
  const lines=text.split(/\r?\n/);
  const matches=[];
  for(let i=0;i<lines.length && matches.length<limit;i++){
    if(expression.test(lines[i])) matches.push({line:i+1,content:lines[i]});
  }
  parentPort.postMessage(matches);
});
`;

function matchFile(worker: Worker, text: string, limit: number, signal?: AbortSignal) {
  signal?.throwIfAborted();
  return new Promise<Array<Omit<GrepResult, "file">>>((resolve, reject) => {
    const timer = setTimeout(
      () => fail(Object.assign(new Error("正则搜索超时"), { code: "TOOL_TIMEOUT" })),
      5000,
    );
    function abort() {
      fail(signal?.reason);
    }
    function cleanup() {
      signal?.removeEventListener("abort", abort);
      clearTimeout(timer);
      worker.off("error", fail);
      worker.off("message", receive);
    }
    function receive(matches: Array<Omit<GrepResult, "file">>) {
      cleanup();
      resolve(matches);
    }
    function fail(error: unknown) {
      cleanup();
      reject(error);
    }
    signal?.addEventListener("abort", abort, { once: true });
    worker.once("error", fail);
    worker.once("message", receive);
    worker.postMessage({ text, limit });
  });
}

export async function grepNative(
  pattern: string,
  options: GrepOptions,
): Promise<{ results: GrepResult[]; error?: string }> {
  const { cwd, include, ignoreCase = false, maxResults = 100, signal } = options;
  let regex: RegExp;
  try {
    regex = new RegExp(pattern, ignoreCase ? "i" : "");
  } catch {
    return { results: [], error: "Invalid regex pattern" };
  }
  if (include) verifyPattern(include);
  const workspace = new WorkspaceFS(options.launchDirectory);
  const base = workspace.check(cwd);
  const results: GrepResult[] = [];
  let worker: Worker | undefined;
  let visited = 0;
  try {
    for (const file of workspace.files(base, signal)) {
      if (++visited % 32 === 0) await yieldToInput();
      if (results.length >= maxResults) break;
      if (
        include &&
        !micromatch.isMatch(relative(base, file).replaceAll("\\", "/"), include, { basename: true })
      )
        continue;
      let data: Buffer;
      try {
        data = workspace.read(file);
      } catch {
        continue;
      }
      if (data.includes(0)) continue;
      worker ??= new Worker(matcherSource, {
        eval: true,
        env: {},
        execArgv: [],
        workerData: { source: regex.source, flags: regex.flags },
      });
      const matches = await matchFile(
        worker,
        data.toString("utf8"),
        maxResults - results.length,
        signal,
      );
      for (const match of matches) results.push({ file, ...match });
    }
    return { results };
  } finally {
    await worker?.terminate();
  }
}
