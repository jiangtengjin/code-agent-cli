import { Chalk } from "chalk";
import { LRUCache } from "lru-cache";
import { Marked, type Token, type Tokens } from "marked";
import { redactText } from "./redact.js";

// 不修改 marked 的全局 tokenizer。模型常用 ~ 表示近似数。
const markdown = new Marked();
markdown.use({ tokenizer: { del: () => undefined } });
const cache = new LRUCache<string, Token[]>({
  max: 500,
  maxSize: 1024 * 1024,
  sizeCalculation: (_, text) => text.length,
});

function lex(text: string): Token[] {
  const cached = cache.get(text);
  if (cached) return cached;
  const tokens = markdown.lexer(text);
  cache.set(text, tokens);
  return tokens;
}

export interface MarkdownOptions {
  color?: boolean;
}

/** 只处理助手正文。先清理终端控制序列，样式全部由本地渲染器产生。 */
export function renderMarkdown(content: string, options: MarkdownOptions = {}): string {
  const text = redactText(content);
  if (!/`|^(?: {0,3}(?:#|[-+*]\s|\d+[.)]\s|~~~|=+|-+))/mu.test(text)) return text;
  const color =
    options.color !== false && !("NO_COLOR" in process.env) && process.env.FORCE_COLOR !== "0";
  const style = new Chalk({ level: color ? 1 : 0 });

  function inline(tokens: Token[] | undefined, raw: string): string {
    if (!tokens) return raw;
    return tokens
      .map((token) => {
        if (token.type === "codespan" && color) return style.cyan(token.text);
        return token.raw;
      })
      .join("");
  }

  function list(token: Tokens.List): string {
    return token.items
      .map((item, index) => {
        const bullet = token.ordered ? `${Number(token.start) + index}. ` : "• ";
        const body = blocks(item.tokens).replaceAll("\n", "\n  ");
        return bullet + body;
      })
      .join("\n");
  }

  function blocks(tokens: Token[]): string {
    return tokens
      .map((token) => {
        switch (token.type) {
          case "heading": {
            const title = inline(token.tokens, token.text);
            return token.depth === 1 ? style.bold.underline(title) : style.bold(title);
          }
          case "list":
            return list(token as Tokens.List);
          case "code": {
            const lines = token.raw.trimEnd().split("\n");
            if (token.codeBlockStyle !== "indented") {
              lines[0] = style.dim(lines[0]);
              const last = lines.length - 1;
              if (last > 0 && /^\s*(?:`{3,}|~{3,})\s*$/u.test(lines[last])) {
                lines[last] = style.dim(lines[last]);
              }
            }
            return lines.join("\n");
          }
          case "paragraph":
          case "text":
            return inline(token.tokens, token.text);
          case "space":
            return "";
          default:
            return token.raw.trimEnd();
        }
      })
      .join("\n");
  }

  try {
    return blocks(lex(text)).trimEnd() || text;
  } catch {
    return text;
  }
}
