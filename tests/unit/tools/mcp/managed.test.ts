import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { revokeTrust, trustWorkspace } from "../../../../src/permissions/trust.js";
import { MCPServerManager } from "../../../../src/tools/mcp/manager.js";
import { ToolRegistry } from "../../../../src/tools/registry.js";

it.runIf(process.platform === "win32" && process.arch === "x64")(
  "MCP 仅在信任及批准后通过受限 stdio 运行，取消时释放工具",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "受限 MCP-"));
    const registry = new ToolRegistry();
    const warnings: string[] = [];
    const manager = new MCPServerManager(
      { demo: { command: "node", args: ["test server.cjs"] } },
      registry,
      { cwd: root, onWarning: (value) => warnings.push(value) },
    );
    const authorize = vi.fn(async () => true);

    try {
      writeFileSync(
        join(root, "test server.cjs"),
        [
          "const rl=require('node:readline').createInterface({input:process.stdin});",
          "rl.on('line',line=>{",
          "const {id,method,params}=JSON.parse(line);",
          "if (id===undefined) return;",
          "let result;",
          "if(method==='initialize') result={protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'test',version:'1'}};",
          "if(method==='tools/list')result={tools:[{name:'probe',inputSchema:{type:'object'}}]};",
          "if(method==='tools/call'){if(params.arguments.wait)return;result={content:[{type:'text',text:process.env.CODE_AGENT_API_KEY?'leaked':'safe'}]}};",
          "console.log(JSON.stringify({jsonrpc:'2.0',id,result}));",
          "});",
        ].join("\n"),
      );
      await manager.startAll(authorize);
      expect(authorize).not.toHaveBeenCalled();
      expect(manager.getSummary().servers).toBe(0);
      trustWorkspace(root, root);
      await manager.startAll(authorize);
      const tool = registry.get("mcp_demo_probe");
      expect(tool, warnings.join("\n")).toBeDefined();
      expect(await tool?.execute({})).toMatchObject({ success: true, data: "safe" });
      const controller = new AbortController();
      const pending = tool?.execute(
        { wait: true },
        { signal: controller.signal, callId: "pending" },
      );
      controller.abort();
      await expect(pending).resolves.toMatchObject({ code: "INTERRUPTED", effect: "unknown" });
      expect(manager.getSummary()).toEqual({ servers: 0, tools: 0 });
      expect(registry.has("mcp_demo_probe")).toBe(false);
    } finally {
      await manager.stopAll();
      revokeTrust(root);
      vi.restoreAllMocks();

      rmSync(root, { recursive: true, force: true });
    }
  },
  15000,
);
