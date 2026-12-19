/** A trailing newline is part of its line, so a missing newline is a real edit. */
function lines(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

type Row = { sign: " " | "+" | "-"; value: string };

/** Myers' shortest edit path. Bound the trace for unrelated whole-file replacements. */
function align(left: string[], right: string[]): Row[] {
  const rows: Row[] = [];
  let first = 0;
  let a = left.length;
  let b = right.length;
  while (first < a && first < b && left[first] === right[first]) {
    rows.push({ sign: " ", value: left[first++] });
  }
  while (a > first && b > first && left[a - 1] === right[b - 1]) {
    a--;
    b--;
  }

  const limit = Math.min(1024, a + b - 2 * first);
  const trace: Int32Array[] = [];
  const offset = limit + 1;
  const frontier = new Int32Array(2 * limit + 3);
  frontier[offset + 1] = first;
  const down = (v: Int32Array, d: number, k: number) =>
    k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]);

  // Reconstruct unchanged diagonals and their intervening insertions/deletions.
  function backtrack() {
    let x = a;
    let y = b;
    const edits: Row[] = [];
    for (let d = trace.length - 1; d >= 0; d--) {
      const k = x - y;
      const prev = k + (down(trace[d], d, k) ? 1 : -1);
      const px = trace[d][offset + prev];
      const py = px - prev;
      while (x > px && y > py) {
        edits.push({ sign: " ", value: left[--x] });
        y--;
      }
      if (!d) break;
      if (x === px) edits.push({ sign: "+", value: right[--y] });
      else edits.push({ sign: "-", value: left[--x] });
    }
    for (let i = edits.length - 1; i >= 0; i--) rows.push(edits[i]);
  }

  let found = false;
  if (a > first && b > first && Math.abs(a - b) <= limit) {
    outer: for (let d = 0; d <= limit; d++) {
      trace.push(frontier.slice());
      for (let k = -d; k <= d; k += 2) {
        let x = down(frontier, d, k) ? frontier[offset + k + 1] : frontier[offset + k - 1] + 1;
        let y = x - k;
        while (x < a && y < b && left[x] === right[y]) {
          x++;
          y++;
        }
        frontier[offset + k] = x;
        if (x === a && y === b) {
          backtrack();
          found = true;
          break outer;
        }
      }
    }
  }
  if (!found) {
    for (let i = first; i < a; i++) rows.push({ sign: "-", value: left[i] });
    for (let i = first; i < b; i++) rows.push({ sign: "+", value: right[i] });
  }
  for (let i = a; i < left.length; i++) rows.push({ sign: " ", value: left[i] });
  return rows;
}

export function generateDiff(
  oldContent: string | undefined,
  newContent: string | undefined,
  file = "file",
): string {
  if (oldContent === newContent) return "";
  const rows = align(lines(oldContent ?? ""), lines(newContent ?? ""));
  const output = [
    `--- ${oldContent === undefined ? "/dev/null" : `a/${file}`}`,
    `+++ ${newContent === undefined ? "/dev/null" : `b/${file}`}`,
  ];
  const hunks: { start: number; end: number }[] = [];
  rows.forEach((row, index) => {
    if (row.sign === " ") return;
    const start = Math.max(index - 3, 0);
    const end = Math.min(index + 4, rows.length);
    const last = hunks.at(-1);
    if (last && last.end >= start) last.end = end;
    else hunks.push({ start, end });
  });
  let cursor = 0;
  let oldLine = 0;
  let newLine = 0;
  for (const { start, end } of hunks) {
    oldLine += start - cursor;
    newLine += start - cursor;
    const oldStart = oldLine;
    const newStart = newLine;
    const header = output.length;
    output.push("");
    for (cursor = start; cursor < end; cursor++) {
      const { sign, value } = rows[cursor];
      if (sign !== "+") oldLine++;
      if (sign !== "-") newLine++;
      output.push(
        sign +
          (value.endsWith("\n") ? value.slice(0, -1) : `${value}\n\\ No newline at end of file`),
      );
    }
    const range = (from: number, to: number) => `${from + (to === from ? 0 : 1)},${to - from}`;
    output[header] = `@@ -${range(oldStart, oldLine)} +${range(newStart, newLine)} @@`;
  }
  return output.join("\n");
}
