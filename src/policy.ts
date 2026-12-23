import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { tmpdir } from "node:os";

// Reuse existing stores in place so upgrades never move an open database or snapshot vault.
export function storageDir(agentDir: string, kind: "history" | "checkpoints") {
  const current = join(agentDir, "piaude-" + kind);
  const legacy = join(agentDir, "pi-claude-" + kind);
  return existsSync(current) || !existsSync(legacy) ? current : legacy;
}

export type TaskPlacement = "side" | "bottom";
const placementFile = "piaude-todo-placement";

export function readTaskPlacement(agentDir: string): TaskPlacement {
  try {
    return readFileSync(join(agentDir, placementFile), "utf8").trim() === "side" ? "side" : "bottom";
  } catch {
    return "bottom";
  }
}

export function saveTaskPlacement(agentDir: string, placement: TaskPlacement) {
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, placementFile), placement + "\n");
}

export const modes = ["accept", "auto"] as const;
export type Mode = (typeof modes)[number];
export const defaultMode: Mode = "auto";
export const labels: Record<Mode, string> = { accept: "Accept mode", auto: "Auto mode" };
export const nextMode = (mode: Mode) => modes[(modes.indexOf(mode) + 1) % modes.length];
export const isEdit = (name: string) => name === "edit" || name === "write";
// Internal UI actions do not run commands or access project files.
const local = new Set(["TodoWrite", "AskUserQuestion"]);
const sensitive =
  /^(?:\.git|\.pi|\.claude|\.codex|\.agents|\.ssh|\.aws|\.gnupg|\.config|\.vscode|\.idea|\.github|\.env(?:\..*)?|\.npmrc|\.gitconfig|\.gitmodules|\.zshrc|\.bashrc|\.profile|\.mcp\.json|AGENTS\.md|CLAUDE\.md|auth\.json|credentials(?:\..*)?|id_.*|.*\.(?:key|pem|p12|pfx))$/i;

function outside(rel: string) {
  return rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel);
}

// Only classify for notification purposes. Vault still validates every saved and restored path.
export function checkpointScope(cwd: string, raw: unknown) {
  if (typeof raw !== "string" || !isAbsolute(raw) || raw.split(/[\\/]/).includes("..")) return "check";
  const target = resolve(cwd, raw);
  if (!outside(relative(cwd, target))) return "check";
  const fromTemp = relative(tmpdir(), target);
  return fromTemp && !outside(fromTemp) ? "external-temp" : "external";
}

// Deliberately conservative. Pi also accepts @ and ~ path prefixes and normalizes
// Unicode spaces. Ambiguous names, links and unexpected file types are excluded from checkpoints.
export function ordinary(cwd: string, raw: unknown): boolean {
  if (
    typeof raw !== "string" ||
    !raw ||
    /^[@~]/.test(raw) ||
    /[\x00-\x1f\x7f]|[^\S ]/u.test(raw) ||
    raw.split(/[\\/]/).includes("..")
  )
    return false;
  if (sep === "\\") {
    // Only allow a colon in an absolute drive prefix, never a drive-relative path or NTFS stream.
    if (raw.replace(/^[a-z]:[\\/]/i, "").includes(":") || /^[\\/]{2}[?.][\\/]/.test(raw)) return false;
  } else if (raw.includes("\\")) return false;
  try {
    const base = realpathSync(cwd);
    const rel = relative(resolve(cwd), resolve(cwd, raw));
    if (!rel || outside(rel)) return false;
    const parts = rel.split(sep);
    if (parts.some((p) => sensitive.test(p))) return false;
    // Windows can silently trim trailing dots/spaces or interpret names as devices.
    if (sep === "\\" && parts.some((p) => /[. ]$|^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p)))
      return false;
    let path = base;
    for (const [i, part] of parts.entries()) {
      path = resolve(path, part);
      try {
        const stat = lstatSync(path);
        if (
          stat.isSymbolicLink() ||
          (i === parts.length - 1 ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory())
        )
          return false;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ENOENT";
      }
    }
    return true;
  } catch {
    return false;
  }
}

export function decision(mode: Mode, name: string): "allow" | "ask" {
  return mode === "auto" || local.has(name) ? "allow" : "ask";
}

export type Task = { content: string; activeForm?: string; status: "pending" | "in_progress" | "completed" };
export function validateTasks(tasks: Task[]) {
  if (
    !Array.isArray(tasks) ||
    tasks.length > 50 ||
    tasks.some(
      (t) =>
        !t ||
        typeof t.content !== "string" ||
        !t.content.trim() ||
        t.content.length > 300 ||
        (t.activeForm !== undefined && typeof t.activeForm !== "string") ||
        !["pending", "in_progress", "completed"].includes(t.status),
    )
  )
    throw Error("Provide up to 50 nonempty tasks.");
  if (tasks.filter((t) => t.status === "in_progress").length > 1)
    throw Error("Keep only one task in progress.");
}
export function taskCommand(tasks: Task[], args: string): Task[] {
  const out = tasks.map((t) => ({ ...t }));
  const [cmd, ...parts] = args.trim().split(/\s+/);
  if (cmd === "clear") return [];
  if (cmd === "add") out.push({ content: parts.join(" "), status: "pending" });
  else {
    const i = Number(parts[0]) - 1;
    if (!out[i] || parts.length !== 1 || !["start", "done", "pending"].includes(cmd))
      throw Error("Use /todo add <text> | start N | done N | pending N | clear");
    if (cmd === "start") for (const t of out) if (t.status === "in_progress") t.status = "pending";
    out[i].status = cmd === "start" ? "in_progress" : cmd === "done" ? "completed" : "pending";
  }
  validateTasks(out);
  return out;
}

export class Meter {
  started = 0;
  output = 0;
  partial = 0;
  chars = 0;
  estimated = 0;
  begin(now = Date.now()) {
    this.started = now;
    this.output = 0;
    this.estimated = 0;
    this.reset();
  }
  reset() {
    this.partial = 0;
    this.chars = 0;
  }
  delta(text: string, reported: number) {
    // Weight non-ASCII text separately to avoid dividing CJK characters by four.
    for (const ch of text) this.chars += ch.codePointAt(0)! > 127 ? 1 : 0.25;
    if (reported > 0) this.partial = reported;
  }
  finish(reported: number) {
    if (reported > 0) this.output += reported;
    else if (this.partial > 0) this.output += this.partial;
    else this.estimated += Math.ceil(this.chars);
    this.reset();
  }
  summary(now = Date.now()) {
    const seconds = Math.max(0, Math.floor((now - this.started) / 1000));
    const time = seconds < 60 ? seconds + "s" : Math.floor(seconds / 60) + "m " + (seconds % 60) + "s";
    const approx = this.estimated > 0 || (!this.partial && this.chars > 0);
    const count = this.output + this.estimated + (this.partial || Math.ceil(this.chars));
    return time + " · ↓ " + (approx ? "≈" : "") + count.toLocaleString("en-US") + " tokens";
  }
}

// Keep one glyph in every frame. ANSI only changes color, never the font,
// baseline or advance width, including at the loop boundary.
export function pulse() {
  return Array.from({ length: 14 }, (_, i) => {
    const k = (1 - Math.cos((2 * Math.PI * i) / 14)) / 2;
    const rgb = [153 + 92 * k, 83 + 90 * k, 67 + 77 * k].map(Math.round).join(";");
    return "\x1b[38;2;" + rgb + "m✻\x1b[39m";
  });
}

// The transformer sees Markdown before parsing. A prefix on the opening
// fence/list/quote/table would break its structure, so put it on a separate line.
export function transcript(markdown: string, role: string) {
  if (!markdown.trim() || !["user", "assistant"].includes(role)) return markdown;
  const mark = role === "user" ? "❯" : "●";
  const heading = /^( {0,3}#{1,6}[ \t]+)/;
  if (heading.test(markdown)) return markdown.replace(heading, "$1" + mark + " ");
  const block = /^(?:\s*\n| {4}|\t| {0,3}(?:```|~~~|>|[-+*]\s|\d+[.)]\s|\||<|\[.+?\]:|\$\$|[-_*]{3,}))/;
  const tableOrSetext = /^[^\n]*\n\s*(?:[|:]?-{3,}|={3,})/;
  return mark + (block.test(markdown) || tableOrSetext.test(markdown) ? "\n\n" : " ") + markdown;
}
