import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const fakeKey = "sk-reliability-7fca834906b74a25b791";

export type Result = { terminated?: boolean; code: number | null; stdout: string; stderr: string };
export type Reply = {
  models?: string[];
  terminate?: boolean;
  hold?: boolean;
  status?: number;
  content?: string;
  calls?: ReturnType<typeof tool>[];
  finishReason?: string;
};

export function tool(name: string, args: object, id = "call-1") {
  return { id, type: "function", function: { name, arguments: JSON.stringify(args) } };
}

export async function offlineCLI(
  cli = fileURLToPath(new URL("../../../dist/index.js", import.meta.url)),
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "四期 离线 ")));
  const cwd = join(root, "登录 服务");
  const home = join(root, "用户");
  const configDir = join(home, ".config", "code-agent");
  const configPath = join(configDir, "config.jsonc");
  const storePath = join(configDir, "sessions");
  const requests: Array<{ url?: string; payload: string }> = [];
  const replies: Reply[] = [];
  let terminate: (() => void) | undefined;
  const server = createServer(async (request, response) => {
    let payload = "";
    request.setEncoding("utf8");
    for await (const chunk of request) payload += chunk;
    requests.push({ url: request.url, payload });
    const reply = replies.shift() ?? { status: 500, content: "意外的模型请求" };
    if (reply.hold) return;
    if (reply.terminate) {
      terminate?.();
      return;
    }
    if (reply.models) {
      response.writeHead(200, { "Content-Type": "application/json", Connection: "close" });
      response.end(JSON.stringify({ data: reply.models.map((id) => ({ id, object: "model" })) }));
      return;
    }
    const { content, calls, finishReason, status = 200 } = reply;
    response.writeHead(status, { "Content-Type": "application/json", Connection: "close" });
    response.end(
      JSON.stringify(
        status !== 200
          ? { error: { message: content ?? "离线错误" } }
          : {
              model: "offline",
              choices: [
                {
                  message: { role: "assistant", content: content ?? null, tool_calls: calls },
                  finish_reason: finishReason ?? (calls ? "tool_calls" : "stop"),
                },
              ],
              usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
            },
      ),
    );
  });
  const dispose = async () => {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>((done) => server.close(() => done()));
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  };
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("回环端点不可用");
    const origin = `http://127.0.0.1:${address.port}`;
    const model = {
      provider: "ollama",
      model: "offline",
      apiKey: fakeKey,
      baseUrl: `${origin}/v1`,
    };
    await mkdir(configDir, { recursive: true });
    await mkdir(cwd);
    await writeFile(join(cwd, "login.ts"), "timeout = 1000\n");
    await writeFile(configPath, JSON.stringify({ model }));
    // 即使 CLI 选错端点，测试也不能将请求发送到外网。
    const preload = join(root, "offline.mjs");
    await writeFile(
      preload,
      `const send = globalThis.fetch;
      globalThis.fetch = async (input, init) => {
        if (new URL(input.url ?? input).origin !== ${JSON.stringify(origin)}) {
          throw new Error("非测试端点");
        }
        const response = await send(input, init);
        // Windows 的 child.kill('SIGINT') 会强制终止进程，改在响应返回时触发 Node 信号处理器。
        if (process.env.TEST_INTERRUPT === "1") process.emit("SIGINT");
        return response;
      };`,
    );

    async function run(
      args: string[],
      options: { stdin?: string; interrupt?: boolean } = {},
    ): Promise<Result> {
      const child = spawn(
        process.execPath,
        ["--import", pathToFileURL(preload).href, cli, ...args],
        {
          cwd,
          windowsHide: true,
          timeout: 8500,
          // 不继承 Vitest 导入的 .env、宿主模型密钥、代理和 NODE_OPTIONS。
          env: {
            PATH: process.env.PATH,
            SystemRoot: process.env.SystemRoot,
            ComSpec: process.env.ComSpec,
            HOME: home,
            USERPROFILE: home,
            XDG_CONFIG_HOME: join(home, ".config"),
            TEMP: root,
            TMP: root,
            TMPDIR: root,
            NO_COLOR: "1",
            TEST_INTERRUPT: options.interrupt ? "1" : "0",
          },
        },
      );
      let killed = false;
      terminate = () => {
        killed = child.kill("SIGKILL");
      };
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (text) => {
        stdout += text;
      });
      child.stderr.setEncoding("utf8").on("data", (text) => {
        stderr += text;
      });
      child.stdin.end(options.stdin);
      const [code, signal] = await once(child, "close");
      terminate = undefined;
      if (killed) return { terminated: true, code, stdout, stderr };
      if (signal) throw new Error(`CLI 未正常结束，信号 ${signal}`);
      return { code, stdout, stderr };
    }
    return {
      cwd,
      home,
      cli,
      preload,
      root,
      configPath,
      storePath,
      model,
      requests,
      replies,
      run,
      dispose,
      prompt: ["--prompt", "检查超时"],
      trust: ["--trust-workspace", cwd],
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}
