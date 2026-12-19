import { runExecutionLoop } from "../session/execution.js";
import { createScopedToolRegistry } from "../tools/scoped-registry.js";
import type { ModeHandler, ModeRunResult, RunContext } from "./handler.js";

/** Edit 仅开放内置文件和搜索能力。 */
const SAFE_EDIT_TOOL_PATTERNS = [
  "read_file",
  "write_file",
  "edit_file",
  "create_file",
  "delete_file",
  "list_dir",
  "glob_search",
  "grep_search",
] as const;

export class EditModeHandler implements ModeHandler {
  readonly mode = "edit" as const;
  readonly maxIterations = 10;

  run(input: string, context: RunContext): Promise<ModeRunResult> {
    return runExecutionLoop(
      input,
      {
        ...context,
        toolRegistry: createScopedToolRegistry(context.toolRegistry, SAFE_EDIT_TOOL_PATTERNS),
      },
      this.maxIterations,
    );
  }
}
