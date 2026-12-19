# Code Agent CLI

Code Agent CLI 是一个终端原生的 AI 编码智能体工具。它把本地代码仓库、文件工具、搜索工具和 MCP 外部工具接入到大模型，让模型可以在终端里理解任务、搜索代码、读取文件、修改文件，并在需要时通过工具调用完成多步骤编码任务。

一句话概括：这是一个面向本地工程仓库的命令行编码助手，目标是用可配置、可扩展、可审计的方式，把 LLM 变成能真正操作项目的开发协作者。

第四期已接入审批、计划恢复、隔离执行和文件撤销。请先阅读[可靠执行使用说明](#可靠执行)，验收覆盖和平台限制见[交付记录](docs/第四期%20可靠执行/测试/四期可靠执行交付记录.md)。

完整设计背景见 [docs/方案设计文档.md](docs/方案设计文档.md)。

## 适合解决什么问题

- 理解陌生项目：快速梳理目录结构、模块职责、关键入口和调用关系。
- 定位代码问题：通过 `glob_search`、`grep_search` 和文件读取工具查找相关实现。
- 小范围代码修改：让模型读取上下文后执行 `create_file`、`write_file`、`edit_file`、`delete_file` 等文件操作。
- 多步骤工程任务：在 Auto 模式下让模型连续执行“分析 -> 调工具 -> 继续分析 -> 再调工具”的循环。
- 接入外部能力：通过 MCP Server 把外部工具统一注册为模型可调用工具。
- 团队内部 CLI 原型：作为 TypeScript + Node.js 实现编码 Agent 的骨架项目，便于继续扩展模型、工具、模式和安全策略。

## 一期完整内容

一期目标是跑通“配置模型 -> 进入终端会话 -> 理解任务 -> 搜索/读取代码 -> 调用工具修改文件 -> 返回结果与统计”的核心闭环。它不是单纯的聊天 CLI，而是一个具备工具执行、模式切换、安全确认和 MCP 扩展能力的编码 Agent MVP。

| 模块 | 一期内容 | 用户价值 |
| --- | --- | --- |
| 项目骨架 | TypeScript、Node.js 20+、pnpm、tsup、Vitest、Biome | 提供可维护、可测试、可持续迭代的 CLI 工程基础 |
| CLI 入口 | `code-agent` 主入口、`init` 配置向导、`config` 配置管理、`--help`、`--version` | 用户可以快速安装、初始化、查看和修改配置 |
| 交互体验 | 终端聊天界面、欢迎信息、输入框、工具调用展示、状态信息、Slash 命令 | 用户在终端内完成完整编码对话，不需要切换应用 |
| 非交互任务 | `--prompt` 单次任务执行 | 支持脚本化、自动化和 CI 场景中的一次性 Agent 调用 |
| 配置系统 | 全局配置、项目配置、环境变量、CLI 参数优先级合并 | 同时满足个人默认配置、项目定制配置和临时覆盖 |
| LLM 接入 | 统一 Provider 接口、OpenAI-compatible Adapter、DeepSeek/Qwen/GLM/Ollama/custom 兼容 | 通过一套接口接入主流模型和私有兼容端点 |
| 工具系统 | ToolRegistry、工具定义、工具执行结果、Tool Calling 循环 | 让模型能把“想做什么”转成真实的文件与搜索操作 |
| 文件工具 | `read_file`、`write_file`、`edit_file`、`create_file`、`delete_file`、`list_dir` | 支持理解、创建、修改和清理项目文件 |
| 搜索工具 | `glob_search`、`grep_search` | 支持快速定位文件、符号、配置、调用点和错误线索 |
| Normal 模式 | 标准问答 + 按需调工具 | 适合日常解释、定位、小范围修改和用户参与式编码 |
| Auto 模式 | 多轮 LLM + 工具调用循环，带最大迭代限制 | 适合较完整的分析、修改、验证类任务 |
| Slash 命令 | `/mode`、`/model`、`/clear`、`/help`、`/usage`、`/exit` 及常用别名 | 会话内快速切换模式、查看状态、清空上下文和退出 |
| MCP 扩展 | stdio MCP Server 管理、工具自动发现、工具注册、工具调用、关闭清理 | 可接入符合隔离要求的工作区 Node 服务 |
| 安全机制 | 工作区信任、分级授权、受保护文件事务、凭据脱敏 | 在效率和安全之间提供明确选择 |
| 可观测信息 | token 使用、任务耗时、工具耗时、迭代次数 | 让用户知道一次任务花了多少上下文、时间和工具步骤 |

## 一期阶段拆分

一期按四个阶段推进，每个阶段都能独立验证，最终组成完整 MVP。

| 阶段 | 目标 | 核心交付 |
| --- | --- | --- |
| Phase 1a：项目骨架 + 核心 CLI | 搭好工程基础，跑通命令入口 | TypeScript 项目、Commander CLI、配置读写、`init`、`config`、`--help`、`--version` |
| Phase 1b：LLM 接入 + 基本对话 | 能在终端和模型对话 | LLM Provider 接口、OpenAI 兼容适配器、DeepSeek-Coder 首个模型、基础聊天界面 |
| Phase 1c：工具系统 + 文件读写 | 让 AI 能读取和编辑项目文件 | ToolRegistry、文件工具、搜索工具、Tool Calling、工具确认、`--yolo`、工具调用展示 |
| Phase 1d：Normal + Auto + MCP | 跑通核心业务闭环 | ModeRouter、Normal、Auto、Slash 命令、MCP stdio 管理、MCP 工具自动发现、端到端流程 |

## 快速开始

项目使用 TypeScript、Node.js 20+ 和 tsup 构建。推荐使用 pnpm。

```bash
pnpm install
pnpm build
node dist/index.js --help
```

初始化全局配置：

```bash
node dist/index.js init
```

启动交互式会话：

```bash
node dist/index.js
```

执行一次性任务：

```bash
node dist/index.js --prompt "请列出审查 TypeScript 项目时的检查步骤"
```

指定模式或模型：

```bash
node dist/index.js --mode auto --prompt "为工具系统拟定回归测试清单"
node dist/index.js --model deepseek-coder
```

## 可靠执行

进入项目根目录后，先用 `/trust` 核对真实路径。陌生项目的配置、规则和自定义 Agent 默认不生效。输入 `/trust allow` 可在当前进程信任工作区，输入 `/trust revoke` 可撤销。项目启动配置变化后需重新确认。即使信任了项目，项目配置也不能重定向凭据或会话存储。

| 要做的事 | 操作 |
| --- | --- |
| 查看或决定一次操作 | 在审批页核对目标、参数和差异，输入 `/approve <ID>` 或 `/reject <ID>`。多条请求须指定 ID。预览失效后重新审批 |
| 管理授权 | 支持授权的操作可在批准时追加 `session` 或 `persistent`，成功后才保存相同参数的许可。用 `/permissions` 查看，`/permissions revoke <ID>` 撤销 |
| 确认或继续计划 | 用 `--mode plan` 生成计划，输入 Y 执行、N 取消，或输入修改意见。失败后用 `code-agent resume <会话ID>` 打开，输入“继续”从未完成步骤重试 |
| 中断与核对 | `/cancel` 或 Ctrl+C 停止当前任务。未决动作须先核实，再用 `/reconcile <ID> applied` 或 `not-applied` 记录结论 |
| 查阅项目规范 | `/rules [路径]` 显示规则来源和覆盖顺序，`/init` 预览并写入项目 AGENTS.md |
| 撤销本会话的文件修改 | `/diff` 看最近一组，`/undo` 预览撤销。用 `/checkpoint [名称]` 建立检查点，`/checkpoint list` 列出，`/restore <ID>` 预览恢复 |

撤销会检查当前文件版本。发生冲突时保留工作树供人工核对。关闭会话存储后只在当前会话内保留撤销信息。外部命令和 MCP 的副作用不在恢复范围内。

### 非交互任务

在 PowerShell 中可对已信任的真实仓库根目录执行一次明确指定的检查。示例假设仓库中有独立的 `check.cjs` 脚本。

```powershell
node dist/index.js --trust-workspace (Get-Location).Path --prompt "说明当前项目结构" --verify "node check.cjs" --yolo
```

`--yolo` 仅预授权这条显式验证命令。模型提出的写操作、终端命令和计划仍须满足各自的授权要求。需要审批时脚本立即返回。标准输出仅包含成功正文，标准错误包含原因、会话 ID 和统计。默认会话列表隐藏脚本会话，可按完整 ID 恢复，或配置 `sessions.includePromptSessions`。

| 退出码 | 含义 |
| --- | --- |
| 0 | 成功且所需验证通过 |
| 1 / 2 / 3 | 内部或存储错误 / 配置错误 / 模型或响应错误 |
| 4 / 5 / 6 | 需要授权、策略拒绝或隔离不可用 / 工具失败或超时 / 执行未完成 |
| 7 / 8 / 130 | 必要验证失败 / 文件冲突或影响待核对 / 取消或中断 |

### 当前平台范围

受保护写入要求 Windows PowerShell 和支持事务的 NTFS，支持不超过 1 MiB 的无损 UTF-8 普通文本。终端和 MCP 仅支持 Windows x64 上的 Node 命令，需要系统 .NET Framework 编译器。进程在隔离工作副本执行，无法直接访问原仓库，默认不开放网络。临时写入不回流。副本排除依赖目录和敏感文件，最多 1 万个文件、128 MiB，单文件上限 16 MiB。隔离不可用时拒绝执行。

如果已通过包管理器安装或 `npm link` 暴露了 bin，也可以直接使用：

```bash
code-agent
code-agent init
code-agent config list
```

## 常用命令

| 命令 | 作用 |
| --- | --- |
| `code-agent` | 进入交互式聊天 |
| `code-agent -p, --prompt <text>` | 非交互执行单次任务 |
| `code-agent -m, --mode <mode>` | 指定默认模式 |
| `code-agent --model <model>` | 临时覆盖模型名称 |
| `code-agent --verify <command>` | 为 `--prompt` 指定必要验证，预授权需同时传入 `--trust-workspace <绝对根路径>` 和 `--yolo` |
| `code-agent --debug` | 输出调试日志 |
| `code-agent init` | 创建全局配置 |
| `code-agent config list` | 查看全局配置 |
| `code-agent config get <key>` | 读取配置项，支持点号路径 |
| `code-agent config set <key> <value>` | 写入配置项，支持点号路径 |
| `code-agent config edit` | 输出全局配置文件路径，供手动编辑 |

交互式会话内支持 Slash 命令：

| Slash 命令 | 别名 | 作用 |
| --- | --- | --- |
| `/help` | `/?`, `/h` | 查看命令 |
| `/model` | `/llm` | 查看当前模型 |
| `/mode <mode>` | - | 切换 `normal`、`auto`、`plan`、`edit` 模式 |
| `/clear` | `/cls` | 清空对话历史 |
| `/usage` | `/tokens` | 查看 token 使用 |
| `/exit` | `/quit`, `/q` | 退出 |

交互时输入 `/` 会出现命令建议，`Tab` 可补全 Slash 命令，`Ctrl+T` 可循环切换模式标签。

## 配置说明

配置文件使用 JSONC 思路设计，读写采用 JSON 兼容格式。

配置来源优先级：

```text
CLI 参数 (--model, --mode, --yolo)
  > 环境变量 CODE_AGENT_*
  > 已信任工作区中允许覆盖的 .code-agent.jsonc 字段
  > 全局配置 ~/.config/code-agent/config.jsonc
```

全局配置由 `code-agent init` 创建。`code-agent config` 系列命令只操作全局配置。

支持的环境变量：

| 环境变量 | 作用 |
| --- | --- |
| `CODE_AGENT_PROVIDER` | 模型厂商，例如 `deepseek`、`qwen`、`glm`、`ollama`、`custom` |
| `CODE_AGENT_MODEL` | 模型名称 |
| `CODE_AGENT_API_KEY` | API Key |
| `CODE_AGENT_BASE_URL` | OpenAI-compatible API 地址 |
| `CODE_AGENT_MODE` | 默认模式，例如 `normal` 或 `auto` |

项目级配置示例：

```jsonc
{
  "model": {
    "provider": "deepseek",
    "model": "deepseek-coder",
    "apiKey": "sk-xxx",
    "baseUrl": "https://api.deepseek.com/v1"
  },
  "mode": "normal",
  "systemPrompt": "你是一个谨慎的编码助手，修改文件前先读取上下文。",
  "mcpServers": {}
}
```

更推荐把密钥放在环境变量中：

```powershell
$env:CODE_AGENT_PROVIDER="deepseek"
$env:CODE_AGENT_MODEL="deepseek-coder"
$env:CODE_AGENT_API_KEY="sk-xxx"
$env:CODE_AGENT_BASE_URL="https://api.deepseek.com/v1"
```

## MCP 配置

MCP 用于把外部工具以统一协议接入 Agent。MCP 接入使用官方 `@modelcontextprotocol/sdk`，一期优先支持 stdio transport。

示例：

```jsonc
{
  "mcpServers": {
    "filesystem": {
      "command": "node",
      "args": ["tools/local-mcp.cjs"],
      "transport": "stdio"
    }
  }
}
```

示例需要项目自行提供可独立运行的 Node stdio 服务，当前不接受自定义环境变量。已信任的交互任务经单次批准后启动服务并发现工具。调用工具另行授权，每轮结束后关闭进程并清理注册项。

MCP 工具在内部会被命名为：

```text
mcp_<serverName>_<toolName>
```

例如 `filesystem/read_file` 可能注册为 `mcp_filesystem_read_file`。

## 内置工具

一期默认工具注册表包含：

| 工具 | 作用 |
| --- | --- |
| `read_file` | 读取文件内容 |
| `write_file` | 写入文件内容 |
| `edit_file` | 基于搜索替换编辑文件 |
| `create_file` | 创建新文件 |
| `delete_file` | 删除文件 |
| `list_dir` | 列出目录内容，支持递归深度和模式过滤 |
| `glob_search` | 用 glob 模式搜索文件 |
| `grep_search` | 在文件中按正则搜索文本 |

文件工具拒绝敏感路径、越界和链接目标。创建时遇到同名文件会停止。编辑默认只允许唯一匹配，替换全部需要显式指定 `replaceAll`。

## 核心执行流程

```text
用户输入
  -> ConfigResolver 合并配置
  -> 创建 LLM Provider
  -> 创建内置 ToolRegistry
  -> ModeRouter 选择处理器，按工作区信任和模式限制工具
  -> 经批准启动所需的 MCP 服务
  -> LLM 请求，携带消息、systemPrompt、工具定义
  -> 校验工具请求、审批、执行并逐一记录结果，拒绝或中断时停止调度
  -> 检查必要验证、清理进程、保存状态并输出执行结果
```

Normal 和 Auto 共用同一套执行循环，差异主要是最大迭代次数：

| 模式 | 一期定位 |
| --- | --- |
| `normal` | 标准问答 + 按需调工具，适合分析和小范围修改 |
| `auto` | 多轮 LLM + 工具调用循环，适合连续搜索、修改、验证 |

## 项目结构

一期目标结构如下：

```text
code-agent-cli/
├── src/
│   ├── index.ts                  # CLI 入口
│   ├── types/                    # Config、Provider、Tool、Mode、MCP 等类型定义
│   ├── cli/                      # Commander 命令、全局选项、init/config 子命令
│   ├── tui/                      # 终端交互层：聊天视图、输入框、状态栏、工具调用展示
│   ├── engine/                   # 会话管理、上下文管理、模式路由、执行循环
│   ├── tools/
│   │   ├── registry.ts           # 工具注册中心
│   │   ├── built-in/             # 文件、搜索、终端、Web 等内置工具
│   │   └── mcp/                  # MCP Client、MCP Server Manager、传输层封装
│   ├── llm/                      # LLM Provider 接口、模型适配器、模型路由、成本追踪
│   ├── config/                   # 配置读写、配置解析、配置向导、Schema
│   └── utils/                    # 日志、路径安全、格式化、确认、API Key 掩码
├── tests/
│   ├── unit/                     # 单元测试
│   ├── integration/              # 集成测试
│   └── e2e/                      # 端到端场景测试
├── docs/
│   ├── 需求分析文档.md
│   ├── 方案设计文档.md
│   ├── UI原型设计方案_v1.md
│   ├── prototypes/               # 原型页面
│   └── superpowers/              # 阶段设计与执行计划
├── package.json
├── tsconfig.json
├── tsup.config.ts
├── biome.json
└── vitest.config.ts
```

## 技术栈

| 层级 | 一期选型 |
| --- | --- |
| 语言 | TypeScript |
| 运行时 | Node.js 20+ |
| CLI | Commander.js |
| TUI / 终端交互 | Ink、readline、chalk、ora |
| LLM 接入 | Provider Adapter、OpenAI-compatible、Vercel AI SDK 方向 |
| MCP | `@modelcontextprotocol/sdk` |
| 配置解析 | `jsonc-parser` |
| Schema 校验 | Zod |
| 包管理 | pnpm |
| 构建 | tsup |
| 测试 | Vitest |
| Lint / Format | Biome |

## 开发命令

```bash
pnpm build
pnpm test
pnpm run lint
pnpm run typecheck
pnpm run format
pnpm run dev
```

对应 npm 也可运行：

```bash
npm run build
npm test
npm run lint
npm run typecheck
```

## 测试策略

测试覆盖重点：

- CLI 命令注册和帮助信息。
- 配置 Schema、配置合并优先级、环境变量覆盖、CLI 参数覆盖。
- OpenAI-compatible Provider 的请求和响应解析。
- 文件工具、搜索工具和工具注册中心。
- Normal / Auto 执行循环、工具调用、最大迭代限制。
- MCP Server Manager 的启动、工具注册、失败回滚、关闭清理、错误映射。
- 聊天界面的 Slash 命令、命令补全、MCP 生命周期和退出清理。

## 设计路线

项目设计文档把整体路线分为三段：

1. Phase 1：MVP 闭环，包括 CLI、配置、LLM 接入、工具系统、Normal / Auto 模式、MCP stdio 集成。
2. Phase 2：增强能力，包括 Plan / Edit 模式、模型路由、上下文压缩、MCP 管理命令、更完整的终端 UI。
3. Phase 3：成熟期能力，包括插件生态、RAG、长期记忆、成本守卫、CI/CD 集成和跨平台分发。

项目一期完成后，后续可以围绕 Plan / Edit、模型路由、MCP 管理命令、UI 体验、安全策略、RAG 和插件生态继续扩展。
