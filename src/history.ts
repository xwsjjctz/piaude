import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  type Stats,
} from "node:fs";
import { join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";

const limit = 100;
const maxBytes = 128 * 1024;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

// Only submitted text belongs here. Never import credentials from login dialogs,
// terminal controls, obvious secrets or a command that immediately exits Pi.
export function eligible(input: string) {
  const text = input.trim();
  if (
    !text ||
    Buffer.byteLength(text) > maxBytes ||
    /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(text)
  )
    return false;
  if (/^\/(?:exit|quit|reload|history|login|logout)(?:\s|$)/i.test(text)) return false;
  if (
    /-----BEGIN [\w ]*PRIVATE KEY-----|\bBearer\s+\S+|\b(?:sk-[\w-]{16,}|gh[pousr]_\w{16,}|github_pat_\w{16,}|AKIA[0-9A-Z]{16})/i.test(
      text,
    )
  )
    return false;
  if (
    /(?:api[_-]?key|token|secret|password|passwd|authorization|cookie)["']?\s*[:=]\s*\S|--(?:api-key|token|password|secret|cookie)\s+\S/i.test(
      text,
    )
  )
    return false;
  return true;
}

function priorText(msg: any): string | undefined {
  if (msg?.role === "bashExecution" && typeof msg.command === "string")
    return (msg.excludeFromContext ? "!!" : "!") + msg.command;
  if (msg?.role !== "user") return;
  if (typeof msg.content === "string") return msg.content;
  if (Array.isArray(msg.content))
    return msg.content
      .filter((p: any) => p?.type === "text" && typeof p.text === "string")
      .map((p: any) => p.text)
      .join("\n");
}

// One-time, bounded import. Read only regular Pi session files with matching
// headers, even if a custom session directory contains unrelated projects.
export function previousInputs(folder: string, cwd: string) {
  const found = new Map<string, number>();
  let remaining = 8 * 1024 * 1024;
  try {
    if (!folder || lstatSync(folder).isSymbolicLink()) return [];
    const files = readdirSync(folder, { withFileTypes: true })
      .filter((f) => f.isFile() && f.name.endsWith(".jsonl"))
      .map((f) => f.name)
      .sort()
      .reverse()
      .slice(0, 32);
    for (const name of files) {
      if (remaining <= 0) break;
      let fd: number | undefined;
      try {
        fd = openSync(join(folder, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const info = fstatSync(fd);
        if (!info.isFile() || !info.size) continue;
        const header = Buffer.alloc(Math.min(8192, info.size));
        const head = header.toString("utf8", 0, readSync(fd, header, 0, header.length, 0)).split("\n", 1)[0];
        const session = JSON.parse(head);
        if (
          session.type !== "session" ||
          typeof session.cwd !== "string" ||
          resolve(session.cwd) !== resolve(cwd)
        )
          continue;
        const length = Math.min(remaining, info.size, 2 * 1024 * 1024);
        const buf = Buffer.alloc(length),
          start = info.size - length;
        const bytes = readSync(fd, buf, 0, length, start);
        remaining -= length;
        const lines = buf.toString("utf8", 0, bytes).split("\n");
        // Skip the header or a possibly incomplete first record.
        for (let i = 1; i < lines.length; i++) {
          const line = lines[i];
          if (line.length > maxBytes * 2 || !line.includes('"message"')) continue;
          try {
            const entry = JSON.parse(line);
            if (entry.type !== "message") continue;
            const text = priorText(entry.message)?.trim();
            const when = Date.parse(entry.timestamp);
            if (text && eligible(text) && Number.isFinite(when) && when > (found.get(text) ?? 0))
              found.set(text, when);
          } catch {
            /* Ignore an incomplete line in a live session. */
          }
        }
      } catch {
        /* A deleted or unreadable session should not stop startup. */
      } finally {
        if (fd !== undefined) closeSync(fd);
      }
    }
  } catch {
    /* Empty or inaccessible directory. */
  }
  return [...found]
    .sort((a, b) => a[1] - b[1])
    .slice(-limit)
    .map(([text]) => text);
}

// Windows uses inherited ACLs; Node's synthetic group/other bits do not reflect them.
function privateMode(info: Stats) {
  return process.platform === "win32" || (info.mode & 0o077) === 0;
}

function safeHistoryFile(info: Stats) {
  return info.isFile() && info.nlink === 1 && privateMode(info);
}

export class InputHistory {
  private db: DatabaseSync;
  constructor(folder: string, cwd: string, sessionDir = "") {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const dir = lstatSync(folder);
    if (!dir.isDirectory() || !privateMode(dir)) throw Error("History directory must be private");
    const path = join(folder, hash(realpathSync(cwd)) + ".sqlite");
    // Windows has no O_NOFOLLOW. Reject existing links before opening their target.
    if (process.platform === "win32") {
      const existing = lstatSync(path, { throwIfNoEntry: false });
      if (existing && !safeHistoryFile(existing)) throw Error("Unsafe history file");
    }
    const fd = openSync(
      path,
      constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      0o600,
    );
    try {
      if (!safeHistoryFile(fstatSync(fd))) throw Error("Unsafe history file");
    } finally {
      closeSync(fd);
    }
    const sqlite = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
    const db = (this.db = new sqlite.DatabaseSync(path));
    try {
      db.exec("PRAGMA busy_timeout=350; PRAGMA secure_delete=ON; PRAGMA trusted_schema=OFF;");
      if (db.prepare("PRAGMA user_version").get()?.user_version === 0) {
        const seed = previousInputs(sessionDir, cwd);
        // A concurrent Pi startup may have finished the import while we read.
        db.exec("BEGIN IMMEDIATE");
        if (db.prepare("PRAGMA user_version").get()?.user_version === 0) {
          db.exec(
            "CREATE TABLE inputs (id INTEGER PRIMARY KEY, digest TEXT NOT NULL UNIQUE, input TEXT NOT NULL); PRAGMA user_version=1;",
          );
          const insert = db.prepare("INSERT INTO inputs(digest,input) VALUES (?,?)");
          for (const value of seed) insert.run(hash(value), value);
        }
        db.exec("COMMIT");
      }
    } catch (error) {
      db.close();
      throw error;
    }
  }
  entries(): string[] {
    return this.db
      .prepare("SELECT input FROM inputs ORDER BY id DESC LIMIT ?")
      .all(limit)
      .map((row) => row.input)
      .filter((s): s is string => typeof s === "string" && eligible(s))
      .reverse();
  }
  add(input: string) {
    const text = input.trim();
    if (!eligible(text)) return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("INSERT OR REPLACE INTO inputs(digest,input) VALUES (?,?)").run(hash(text), text);
      this.db
        .prepare("DELETE FROM inputs WHERE id NOT IN (SELECT id FROM inputs ORDER BY id DESC LIMIT ?)")
        .run(limit);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  clear() {
    this.db.exec("DELETE FROM inputs");
  }
  close() {
    this.db.close();
  }
}

export class SessionHistory {
  private items = new Set<string>();
  add(input: string) {
    const text = input.trim();
    if (!eligible(text)) return;
    this.items.delete(text);
    this.items.add(text);
    if (this.items.size > limit) this.items.delete(this.items.values().next().value!);
  }
  load(branch: readonly { type: string; message?: unknown }[]) {
    this.clear();
    for (const entry of branch) {
      if (entry.type !== "message") continue;
      const text = priorText(entry.message);
      if (text) this.add(text);
    }
  }
  entries() {
    return [...this.items].reverse();
  }
  clear() {
    this.items.clear();
  }
}

// Only called on explicit scope change. Never import sessions from other directories.
export function recentDirectories(folder: string, cwd: string, current: string[]) {
  const unique = new Set(current);
  const dir = lstatSync(folder);
  if (!dir.isDirectory() || !privateMode(dir)) return current;
  const own = hash(realpathSync(cwd)) + ".sqlite";
  const files = readdirSync(folder, { withFileTypes: true }).flatMap((file) => {
    if (!file.isFile() || file.name === own || !/^[a-f0-9]{64}\.sqlite$/.test(file.name)) return [];
    const path = join(folder, file.name);
    try {
      const info = lstatSync(path);
      if (safeHistoryFile(info)) return [{ path, time: info.mtimeMs }];
    } catch {
      /* Concurrent removal. */
    }
    return [];
  });
  const sqlite = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
  let remaining = 8 * 1024 * 1024;
  for (const { path } of files.sort((a, b) => b.time - a.time).slice(0, 32)) {
    let db: DatabaseSync | undefined;
    try {
      db = new sqlite.DatabaseSync(path, { readOnly: true });
      db.exec("PRAGMA trusted_schema=OFF");
      if (db.prepare("PRAGMA user_version").get()?.user_version !== 1) continue;
      for (const { input } of db
        .prepare("SELECT input FROM inputs WHERE length(CAST(input AS BLOB)) <= ? ORDER BY id DESC LIMIT ?")
        .iterate(maxBytes, limit)) {
        if (typeof input !== "string" || unique.has(input) || !eligible(input)) continue;
        remaining -= Buffer.byteLength(input);
        if (remaining < 0) return [...unique];
        unique.add(input);
      }
    } catch {
      /* A locked or invalid database should not block other results. */
    } finally {
      db?.close();
    }
  }
  return [...unique];
}
