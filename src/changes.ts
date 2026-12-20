import { stripVTControlCharacters } from "node:util";

export type Stats = { added: number; removed: number };
export type DisplayDiff = (before: string, after: string, context?: number) => { diff: string };
export const safeText = (s: string) =>
  stripVTControlCharacters(s)
    .replace(/\t/g, "    ")
    .replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "�");

export function stats(diff: string): Stats {
  let added = 0,
    removed = 0;
  // Pi's display format prefixes changed lines with a sign and a line number.
  for (const row of diff.matchAll(/^([+-]) *\d+ /gm)) {
    if (row[1] === "+") added++;
    else removed++;
  }
  return { added, removed };
}

export function lineCount(s: string) {
  let n = s.length && !s.endsWith("\n") ? 1 : 0;
  for (let i = s.indexOf("\n"); i !== -1; i = s.indexOf("\n", i + 1)) n++;
  return n;
}

export function writeDiff(before: string, after: string, generate: DisplayDiff) {
  if (before === after) return "";
  // Limit worst-case work on the UI thread for whole-file rewrites.
  if (before.length + after.length > 2 * 1024 * 1024) throw Error("File too large for preview");
  if (lineCount(before) + lineCount(after) > 100000) throw Error("Too many lines for preview");
  if (!before || !after) {
    const lines = (before || after).split("\n");
    if (!lines.at(-1)) lines.pop();
    const sign = before ? "-" : "+";
    return lines.map((s, i) => sign + (i + 1) + " " + s).join("\n");
  }
  let start = 0;
  while (start < before.length && before[start] === after[start]) start++;
  let a = before.length,
    b = after.length;
  while (a > start && b > start && before[a - 1] === after[b - 1]) {
    a--;
    b--;
  }
  if (lineCount(before.slice(start, a)) + lineCount(after.slice(start, b)) > 6000)
    throw Error("Rewrite too large for preview");
  return generate(before, after, 3).diff;
}

export function parseRow(raw: string) {
  const m = /^([ +\-]) *(\d+) (.*)$/s.exec(raw);
  if (!m) return { sign: " ", number: "", text: raw.trim() === "..." ? "⋯" : safeText(raw) };
  return { sign: m[1], number: m[2], text: safeText(m[3].replace(/\r$/, "")) };
}

export function diffSize(cols: number, rows: number) {
  const narrow = cols < 100;
  return {
    narrow,
    width: Math.max(1, Math.min(cols - 2, narrow ? 90 : Math.max(54, Math.min(112, Math.floor(cols * 0.52))))),
    height: Math.max(1, Math.min(rows - 2, Math.floor(rows * 0.8), 52)),
  };
}
