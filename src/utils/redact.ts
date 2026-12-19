import { stripVTControlCharacters } from "node:util";

const mask = "[REDACTED]";
const secrets = new Set<string>();
const sensitiveField =
  /^(?:(?:[\w-]{1,80}[-_])?api[-_]?key|authorization|proxy-authorization|password|secret|access[-_]?token|refresh[-_]?token|token|client[-_]?secret|cookie|set-cookie|private[-_]?key)$/i;
const credentialPattern =
  /\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[a-z0-9_]{16,}|AKIA[A-Z0-9]{16})\b|-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z]+ )?PRIVATE KEY-----|$)|\b(?:Bearer|Basic)\s+[a-z0-9.+/_=~-]+|(?:["']?\b(?:[\w-]{0,80}api[-_]?key|(?:proxy-)?authorization|password|(?:access|refresh)[-_]?token|client[-_]?secret|private[-_]?key)["']?\s*[:=]\s*)(?:(?:Bearer|Basic)\s+)?(?:"(?:\\.|[^"\\\n])+"|'(?:\\.|[^'\\\n])+'|[^\s,}\]]+)/gi;

// Node 20's VT stripper can leave OSC titles with non-ASCII content behind.
function stripControls(value: string): string {
  const controlStrings =
    // biome-ignore lint/suspicious/noControlCharactersInRegex: OSC, DCS, APC and PM payloads end with BEL or ST.
    /(?:\u001b[\]P_^X]|[\u0090\u0098\u009d-\u009f])[\s\S]*?(?:\u0007|\u001b\\|\u009c|$)/g;
  return stripVTControlCharacters(value.replace(controlStrings, ""))
    .replace(/\r\n/g, "\n")
    .replace(/(?![\n\t])[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, "");
}

export function registerSecret(value?: string): void {
  if (!value || /^\$\{[A-Z0-9_]+\}$/.test(value)) return;
  // A tool result can itself contain serialized arguments or diagnostics from another tool.
  let escaped = value;
  for (let layer = 0; layer <= 3; layer++) {
    secrets.add(escaped);
    const next = JSON.stringify(escaped).slice(1, -1);
    if (next === escaped) break;
    escaped = next;
  }
  const normalized = stripControls(value);
  if (normalized) secrets.add(normalized);
}

export function containsSecret(value: string): boolean {
  for (const secret of secrets) {
    if (value.includes(secret)) return true;
  }
  credentialPattern.lastIndex = 0;
  return credentialPattern.test(value);
}

function filterText(text: string, depth: number): string {
  if (depth > 64) return mask;
  // Parse complete JSON before replacing quoted values, keeping tool.arguments valid JSON.
  // Retain the original whitespace for unmodified text, including source and diffs.
  const start = /^\s*(?:\{|\[|"\s*[\[{])/.test(text) ? 0 : text.search(/\{\s*"/);
  if (start >= 0) {
    try {
      const payload = text.slice(start);
      const parsed = JSON.parse(payload);
      const safe = JSON.stringify(filter(parsed, depth + 1));
      const prefix = start > 0 ? filterText(text.slice(0, start), depth + 1) : "";
      return prefix + (safe !== JSON.stringify(parsed) || containsSecret(payload) ? safe : payload);
    } catch {
      // A CLI error may contain an incomplete JSON fragment. Scrub it as plain text.
    }
  }
  let result = stripControls(text);
  for (const secret of Array.from(secrets).sort((a, b) => b.length - a.length)) {
    result = result.replaceAll(secret, mask);
  }
  return result.replace(credentialPattern, mask);
}

function filter(value: unknown, depth: number): unknown {
  if (depth > 64) return mask;
  if (typeof value === "string") return filterText(value, depth);
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => filter(item, depth + 1));
  if (value instanceof Error) return new Error(filterText(value.message, depth + 1));
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => {
      const name = filterText(key, depth + 1);
      if ((sensitiveField.test(key) || sensitiveField.test(name)) && item != null)
        return [name, mask];
      if (/^env$/i.test(name) && item && typeof item === "object") {
        return [
          name,
          Object.fromEntries(Object.keys(item).map((k) => [filterText(k, depth + 1), mask])),
        ];
      }
      return [name, filter(item, depth + 1)];
    }),
  );
}

export function redactText(text: string): string {
  return filterText(text, 0);
}

/** Always clone the display copy. Do not mutate executable tool arguments. */
export function redact<T>(value: T): T {
  return filter(value, 0) as T;
}

export function registerCredentials(config: unknown): void {
  if (!config || typeof config !== "object") return;
  for (const [key, value] of Object.entries(config)) {
    if (sensitiveField.test(key) && typeof value === "string") registerSecret(value);
    else if (key === "env" && value && typeof value === "object") {
      for (const item of Object.values(value)) if (typeof item === "string") registerSecret(item);
    } else registerCredentials(value);
  }
}
