import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ordinary } from "./policy.ts";

export type Revision = { digest: string; mode: number; size: number } | null;
export type Change = { path: string; before: Revision; after: Revision };
export type Batch = { changes: Change[]; skipped?: number };
const limit = 8 * 1024 * 1024;
const hash = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const idPattern = /^[a-f0-9]{64}$/;
export const equal = (a: Revision, b: Revision) => a?.digest === b?.digest && a?.mode === b?.mode;
export const reverse = (list: Change[]) =>
  list
    .slice()
    .reverse()
    .map((c) => ({ path: c.path, before: c.after, after: c.before }));
const missing = (e: unknown) => (e as NodeJS.ErrnoException)?.code === "ENOENT";

export function combine(changes: Change[]) {
  const index = new Map<string, Change>(),
    conflicts = new Set<string>();
  for (const c of changes) {
    const last = index.get(c.path);
    if (last && !equal(last.after, c.before)) conflicts.add(c.path);
    index.set(c.path, { ...c, before: last ? last.before : c.before });
  }
  return { changes: [...index.values()].filter((c) => !equal(c.before, c.after)), conflicts: [...conflicts] };
}
function validated(rev: Revision) {
  return (
    rev === null ||
    (rev &&
      idPattern.test(rev.digest) &&
      Number.isSafeInteger(rev.mode) &&
      rev.mode >= 0 &&
      rev.mode <= 0o777 &&
      Number.isSafeInteger(rev.size) &&
      rev.size >= 0 &&
      rev.size <= limit)
  );
}

// Nothing under cwd is scanned. The session transcript only stores an opaque
// record ID. Each project's session has an independent, private object store.
export class Vault {
  readonly cwd: string;
  readonly dir?: string;
  private memory = new Map<string, Buffer>();
  constructor(cwd: string, sessionId: string, root?: string) {
    this.cwd = realpathSync(cwd);
    if (root) this.dir = join(root, hash(JSON.stringify([this.cwd, sessionId])));
  }
  private file(id: string) {
    if (!idPattern.test(id)) throw Error("Invalid checkpoint reference");
    return join(this.dir!, id);
  }
  private get(id: string) {
    const b = this.dir ? readFileSync(this.file(id)) : this.memory.get(id);
    if (!b || hash(b) !== id) throw Error("Missing or damaged snapshot");
    return b;
  }
  text(rev: Revision) {
    if (!rev) return "";
    const bytes = this.get(rev.digest);
    if (bytes.length !== rev.size || bytes.includes(0)) throw Error("Unavailable text snapshot");
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  }
  private put(bytes: Buffer) {
    const id = hash(bytes);
    if (!this.dir) this.memory.set(id, bytes);
    else {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      const dest = this.file(id);
      try {
        writeFileSync(dest, bytes, { flag: "wx", mode: 0o600 });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        this.get(id);
      }
    }
    return id;
  }
  save(batch: Batch) {
    return this.put(Buffer.from(JSON.stringify(batch)));
  }
  load(id: string): Batch {
    const batch = JSON.parse(this.get(id).toString("utf8")) as Batch;
    if (
      !Array.isArray(batch.changes) ||
      batch.changes.some((c) => typeof c.path !== "string" || !validated(c.before) || !validated(c.after))
    )
      throw Error("Invalid checkpoint");
    return batch;
  }
  path(raw: unknown) {
    if (!ordinary(this.cwd, raw)) throw Error("Protected or unsupported file");
    const target = resolve(this.cwd, raw as string);
    const name = relative(this.cwd, target);
    if (!ordinary(this.cwd, name)) throw Error("Unsupported path");
    if (this.dir) {
      const fromStore = relative(dirname(this.dir), target);
      if (!isAbsolute(fromStore) && fromStore !== ".." && !fromStore.startsWith(".." + sep))
        throw Error("Inside checkpoint storage");
    }
    return name;
  }
  private inspect(file: string, save: boolean): Revision {
    let fd: number;
    try {
      fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (e) {
      if (missing(e)) return null;
      throw e;
    }
    try {
      const s = fstatSync(fd);
      if (s.size > limit) throw Error("File exceeds 8 MiB");
      if (!s.isFile() || s.nlink !== 1 || (s.mode & 0o7000) !== 0)
        throw Error("Unsupported file");
      const b = readFileSync(fd);
      const end = fstatSync(fd);
      if (end.size !== s.size || end.mtimeMs !== s.mtimeMs || b.length !== s.size)
        throw Error("File changed during capture");
      return { digest: save ? this.put(b) : hash(b), mode: s.mode & 0o777, size: b.length };
    } finally {
      closeSync(fd);
    }
  }
  capture(path: string, save = true) {
    return this.inspect(join(this.cwd, this.path(path)), save);
  }
  check(changes: Change[]) {
    const conflicts: string[] = [];
    for (const c of changes) {
      try {
        if (!equal(this.capture(c.path, false), c.before)) throw Error("Modified externally");
        for (const r of [c.before, c.after])
          if (r && this.get(r.digest).length !== r.size) throw Error("Corrupt snapshot");
      } catch {
        conflicts.push(c.path);
      }
    }
    return conflicts;
  }
  private replace(c: Change) {
    const target = join(this.cwd, this.path(c.path));
    const tmp = join(dirname(target), ".pi-rewind-" + randomUUID());
    const hold = tmp + ".old";
    let staged = false,
      held = false;
    try {
      if (c.after) {
        const bytes = this.get(c.after.digest);
        if (bytes.length !== c.after.size) throw Error("Invalid snapshot");
        writeFileSync(tmp, bytes, { flag: "wx", mode: 0o600 });
        staged = true;
        chmodSync(tmp, c.after.mode);
      }
      if (!equal(this.capture(c.path, false), c.before)) throw Error("Changed before restore: " + c.path);
      if (c.before) {
        renameSync(target, hold);
        held = true;
        if (!equal(this.inspect(hold, false), c.before)) throw Error("Changed while restoring: " + c.path);
      }
      // link never overwrites a file which appeared after the last check.
      if (staged) linkSync(tmp, target);
    } catch (e) {
      if (held) {
        try {
          linkSync(hold, target);
          unlinkSync(hold);
        } catch {
          throw Error("Restore interrupted. Original retained at " + hold);
        }
      }
      throw e;
    } finally {
      if (staged)
        try {
          unlinkSync(tmp);
        } catch {}
    }
    if (held)
      try {
        unlinkSync(hold);
      } catch {}
  }
  apply(changes: Change[]) {
    const conflicts = this.check(changes);
    if (conflicts.length) throw Error("Not restored. Changed or unavailable: " + conflicts.join(", "));
    const done: Change[] = [];
    try {
      for (const change of changes) {
        this.replace(change);
        done.push(change);
      }
    } catch (e) {
      const failed: string[] = [];
      for (const back of reverse(done))
        try {
          this.replace(back);
        } catch {
          failed.push(back.path);
        }
      if (failed.length) throw Error("Recovery needed for " + failed.join(", ") + ". Snapshots retained.");
      throw e;
    }
  }
}
