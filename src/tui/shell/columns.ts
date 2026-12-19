import stringWidth from "string-width";

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function dropLastGrapheme(text: string): string {
  const last = graphemes.segment(text).containing(text.length - 1);
  return last ? text.slice(0, last.index) : "";
}

/** 折行只用于显示，命令和获批的原始参数保持不变。 */
export function wrapColumns(text: string, columns: number): string[] {
  const width = Math.max(2, columns);
  const lines: string[] = [];
  for (const part of text.replaceAll("\t", "    ").split("\n")) {
    let line = "";
    let used = 0;
    for (const { segment } of graphemes.segment(part)) {
      const size = stringWidth(segment);
      if (used + size > width) {
        lines.push(line);
        used = 0;
        line = "";
      }
      line += segment;
      used += size;
    }
    lines.push(line);
  }
  return lines;
}
