import { Box, Text } from "ink";
import { canGrantPermission } from "../../permissions/policy.js";
import { redact, redactText } from "../../utils/redact.js";
import { wrapColumns } from "../shell/columns.js";
import type { ShellApprovalEntry, ShellApprovalState } from "../shell/state.js";

export interface ApprovalsSceneProps {
  approvals: ShellApprovalState;
  selection?: ApprovalSelection;
  columns?: number;
}

export type ApprovalSelection = { id: string; page: number };

const RISK_PRIORITY: Record<ShellApprovalEntry["risk"], number> = {
  high: 0,
  medium: 1,
  low: 2,
};

function sortApprovals(left: ShellApprovalEntry, right: ShellApprovalEntry): number {
  if (left.status !== right.status) {
    return left.status === "pending" ? -1 : 1;
  }

  const riskDelta = RISK_PRIORITY[left.risk] - RISK_PRIORITY[right.risk];
  if (riskDelta !== 0) {
    return riskDelta;
  }

  return right.requestedAt.localeCompare(left.requestedAt);
}

export function pendingApprovals(approvals: ShellApprovalState): ShellApprovalEntry[] {
  return approvals.items.filter((entry) => entry.status === "pending").sort(sortApprovals);
}

const pageSize = 8;

export function approvalPages(approval: ShellApprovalEntry, columns: number): string[][] {
  const { request, summary } = approval;
  const args = request && JSON.stringify(redact(request.toolCall.args));
  const body = [
    request?.workingDirectory && `工作区 ${request.workingDirectory}`,
    args && args !== "{}" && !summary.includes(args) && args,
    summary,
    request?.diff,
  ]
    .filter(Boolean)
    .join("\n");
  const pages: string[][] = [];
  const lines = wrapColumns(redactText(body), columns - 2);
  for (let i = 0; i < lines.length; i += pageSize) pages.push(lines.slice(i, i + pageSize));
  return pages;
}

function ApprovalDetails({
  entry,
  page,
  columns,
}: {
  entry: ShellApprovalEntry;
  page: number;
  columns: number;
}) {
  const pages = approvalPages(entry, columns);
  const index = Math.min(page, pages.length - 1);
  const { request, id } = entry;
  const name = request?.toolCall.name ?? "";
  const file = /^(?:create|edit|write|delete)_file$/u.test(name);
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text bold>{`${id} · ${redactText(name)} · ${entry.risk}`}</Text>
      <Text dimColor>{pages[index].map((line) => `│ ${line}`).join("\n")}</Text>
      {file && request?.diff ? <Text>文件变更可用 /undo 撤销</Text> : null}
      {pages.length > 1 ? <Text>{`← → 翻页 ${index + 1}/${pages.length}`}</Text> : null}
      <Text color="yellow">{`/approve ${id} 批准一次`}</Text>
      <Text>{`/reject ${id} 拒绝`}</Text>
      {name && canGrantPermission(name) ? (
        <Text dimColor>可追加 session 或 persistent 授权相同参数</Text>
      ) : null}
      {name === "run_terminal" ? <Text>{`/approve ${id} verify 作为验证`}</Text> : null}
      <Text>↑ ↓ 选择 · Y 批准 · N 拒绝</Text>
    </Box>
  );
}

export function ApprovalsScene({ approvals, selection, columns = 80 }: ApprovalsSceneProps) {
  const sortedItems = [...approvals.items].sort(sortApprovals);
  const pendingCount = sortedItems.filter((approval) => approval.status === "pending").length;
  const resolvedCount = sortedItems.length - pendingCount;
  const selected = sortedItems.find(
    (item) => item.status === "pending" && (!selection || selection.id === item.id),
  );

  return (
    <Box flexDirection="column">
      <Text>Approvals</Text>
      <Text dimColor>
        Pending: {pendingCount} | Resolved: {resolvedCount}
      </Text>
      {sortedItems.length === 0 ? (
        <Text dimColor>No approvals yet</Text>
      ) : (
        sortedItems.slice(0, pendingCount + 3).map((approval) => (
          <Text key={approval.id} dimColor={approval.status !== "pending"}>
            {`${approval === selected ? "❯ " : "  "}${approval.id}  ${redactText(approval.title)} [${approval.status}]`}
          </Text>
        ))
      )}
      {selected ? (
        <ApprovalDetails entry={selected} page={selection?.page ?? 0} columns={columns} />
      ) : pendingCount > 0 ? (
        <Text>当前审批已失效，请按 ↑ ↓ 重新选择</Text>
      ) : null}
    </Box>
  );
}
