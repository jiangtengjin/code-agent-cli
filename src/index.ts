#!/usr/bin/env node

/**
 * Code Agent CLI - 入口文件
 *
 * 功能：注册所有 CLI 命令并解析命令行参数
 * 用法：
 *   code-agent          进入交互式 TUI 模式（Phase 1b 实现）
 *   code-agent --help   查看帮助
 *   code-agent init     运行配置向导
 *   code-agent config   管理配置
 */

import { createProgram } from "./cli/commands.js";

import { CommanderError } from "commander";
import { redactText } from "./utils/redact.js";
const program = createProgram()
  .exitOverride()
  // Commander 默认先输出原始错误，统一由下方的错误映射负责脱敏及首行前缀。
  .configureOutput({ writeErr: () => {} });
try {
  await program.parseAsync();
} catch (error) {
  if (error instanceof CommanderError && error.exitCode === 0) process.exitCode = 0;
  else {
    console.error(
      `[CONFIG_ERROR] ${redactText(error instanceof Error ? error.message : String(error))}`,
    );
    process.exitCode = 2;
  }
}
