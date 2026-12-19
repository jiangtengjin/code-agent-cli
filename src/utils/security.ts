export { isSensitivePath, requiresExtraConfirm } from "./path.js";

const DANGEROUS_COMMANDS = [
  /^rm\s+-rf\s+\//,
  /^dd\s+/,
  /^mkfs/,
  /^:\(\)\{ :\|:&\};:/,
  /^>\s+\/dev\/sda/,
];

export function isDangerousCommand(command: string): boolean {
  return DANGEROUS_COMMANDS.some((pattern) => pattern.test(command.trim()));
}
