import { createReadStream } from "node:fs";
import { readdir } from "node:fs/promises";
import { createInterface } from "node:readline";
import { join } from "node:path";

export function blank() {
  return {
    input: 0,
    output: 0,
    read: 0,
    write: 0,
    reasoning: 0,
    cost: 0,
    count: 0,
    unpriced: 0,
    provider: 0,
    total: 0,
    tools: 0,
    prompts: 0,
    compactions: 0,
  };
}
export type Totals = ReturnType<typeof blank>;
type Row = {
  type?: string;
  timestamp?: string;
  id?: string;
  model?: string;
  provider?: string;
  message?: { role?: string; model?: string; provider?: string; usage?: Usage };
  usage?: Usage;
};
type Usage = {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  reasoning?: number;
  totalTokens?: number;
  cost?: { total?: number; totalFromProvider?: boolean };
};
export const number = (v: number) => v.toLocaleString("en-US");
export const short = (n: number) =>
  n >= 1e6 ? (n / 1e6).toFixed(2) + "m" : n >= 1000 ? (n / 1000).toFixed(1) + "k" : String(n);
export const price = (t: Totals) =>
  !t.count || t.unpriced === t.count
    ? "—"
    : (t.provider === t.count ? "" : "≈") + "$" + t.cost.toFixed(4) + (t.unpriced ? "*" : "");
const positive = (n?: number) => (typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0);
export function merge(t: Totals, source: Totals) {
  for (const key of Object.keys(t) as (keyof Totals)[]) t[key] += source[key];
  return t;
}
export function measure(entry: Row) {
  if (!entry || typeof entry !== "object") return;
  const msg = entry.type === "message" ? entry.message : undefined;
  const t = blank();
  if (msg?.role === "user") {
    t.prompts++;
    return { t };
  }
  const tool = msg?.role === "toolResult";
  const summary = entry.type === "compaction" || entry.type === "branch_summary";
  if (!tool && !summary && msg?.role !== "assistant" && entry.type !== "usage") return;
  if (tool) t.tools++;
  if (entry.type === "compaction") t.compactions++;
  const u = msg ? msg.usage : entry.usage;
  if (!u) return { t };
  t.input = positive(u.input);
  t.output = positive(u.output);
  t.read = positive(u.cacheRead);
  t.write = positive(u.cacheWrite);
  t.reasoning = positive(u.reasoning);
  t.total = t.input + t.output + t.read + t.write || positive(u.totalTokens);
  t.cost = positive(u.cost?.total);
  if (!t.total && !t.cost) return { t };
  t.count++;
  if (u.cost?.totalFromProvider && typeof u.cost.total === "number") t.provider++;
  else if (!t.cost) t.unpriced++;
  const group = tool
    ? "Tools / agents"
    : summary
      ? "Summaries"
      : [msg?.provider ?? entry.provider, msg?.model ?? entry.model].filter(Boolean).join("/") || "Other";
  return { t, group };
}
export function summarize(entries: readonly Row[]) {
  const total = blank(),
    groups = new Map<string, Totals>();
  for (const e of entries) {
    const row = measure(e);
    if (!row) continue;
    merge(total, row.t);
    if (row.group) groups.set(row.group, merge(groups.get(row.group) ?? blank(), row.t));
  }
  return { total, groups };
}
export function day(d: Date) {
  return [
    d.getFullYear(),
    String(d.getMonth() + 1).padStart(2, "0"),
    String(d.getDate()).padStart(2, "0"),
  ].join("-");
}

// /stats only. Read Pi's own saved sessions, one line at a time. No second
// transcript, no prompt extraction, no upload. Copied fork prefixes share IDs.
export async function history(root: string, signal?: AbortSignal) {
  const days = new Map<string, Totals>(),
    seen = new Set<string>();
  let skipped = 0,
    files = 0;
  const scan = async (dir: string, descend: boolean): Promise<void> => {
    let items;
    try {
      items = await readdir(dir, { withFileTypes: true });
    } catch (e: any) {
      if (e.code !== "ENOENT") skipped++;
      return;
    }
    for (const f of items) {
      if (signal?.aborted) return;
      const path = join(dir, f.name);
      if (descend && f.isDirectory()) {
        await scan(path, false);
        continue;
      }
      if (!f.isFile() || !f.name.endsWith(".jsonl")) continue;
      const stream = createReadStream(path, { encoding: "utf8" });
      try {
        const lines = createInterface({ input: stream, crlfDelay: Infinity });
        for await (const line of lines) {
          if (signal?.aborted) return;
          if (!line.trim()) continue;
          let e: Row;
          try {
            e = JSON.parse(line);
          } catch {
            skipped++;
            continue;
          }
          const row = measure(e);
          if (!row || !e.timestamp) continue;
          const date = new Date(e.timestamp);
          if (!Number.isFinite(date.getTime())) {
            skipped++;
            continue;
          }
          if (e.id) {
            const key = e.timestamp + "|" + e.id;
            if (seen.has(key)) continue;
            seen.add(key);
          }
          const key = day(date);
          days.set(key, merge(days.get(key) ?? blank(), row.t));
        }
        files++;
      } catch {
        skipped++;
      } finally {
        stream.destroy();
      }
    }
  };
  await scan(root, true);
  return { days, skipped, files };
}
