/** Name-only checks. WorkspaceFS also verifies identity, links and file contents. */
const forbidden =
  /^(?:\.git|\.env.*|\.ssh|\.aws|\.azure|\.gnupg|\.kube|\.docker|\.config|\.npmrc|\.netrc|\.pypirc|\.git-credentials|\.codex|\.claude|\.code-agent(?:\.jsonc?)?|node_modules|id_(?:rsa|dsa|ed25519|ecdsa).*|credentials.*|.*-secret.*|.*\.(?:pem|key|pfx|p12|jks))$/i;

export function isSensitivePath(filePath: string): boolean {
  return filePath.split(/[\\/]/).some((segment) => forbidden.test(segment));
}

export function requiresExtraConfirm(filePath: string): boolean {
  return isSensitivePath(filePath);
}
