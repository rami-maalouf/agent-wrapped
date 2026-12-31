// shared helpers for collectors. keep this small.
import { Database } from "bun:sqlite";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

/** true when sqlite could not read now but can read later: another process holds a lock or replays the log. */
export function isBusy(err: unknown): boolean {
  return /^SQLITE_(BUSY|LOCKED|CANTOPEN|IOERR|PROTOCOL|READONLY)/.test(String((err as { code?: unknown } | null)?.code ?? ""));
}

const hasLog = (path: string) => (statSync(`${path}-wal`, { throwIfNoEntry: false })?.size ?? 0) > 0;

/**
 * open a sqlite store of another app for reading. null when there is no store, or when the file
 * is not a database. throws when the store stays busy, so that the caller can try again: a
 * store that was not read must never look like an empty one.
 */
export function openReadOnly(path: string): Database | null {
  if (!existsSync(path)) return null;
  for (let attempt = 1; ; attempt++) {
    let db: Database | undefined;
    try {
      db = new Database(path, { readonly: true });
      // an app that is open can hold a lock for a moment: wait for it
      db.exec("pragma busy_timeout = 5000");
      db.exec("pragma query_only = on");
      // the open is lazy: read once, so a store that cannot be read fails here and not later
      db.query("select count(*) from sqlite_master").get();
      return db;
    } catch (err) {
      db?.close();
      // new rows are in the log next to the file until sqlite moves them into it. immutable mode
      // does not read that log, so with a log present it would drop rows with no error.
      if (!hasLog(path)) break;
      if (!isBusy(err)) return null;
      if (attempt >= 20) throw err;
      Bun.sleepSync(25 * attempt);
    }
  }
  // some stores refuse a plain read-only open while their app is closed (sqlite wants to
  // write a lock or journal file). immutable mode reads the file as it is and writes nothing.
  try {
    const db = new Database(`file:${encodeURI(path)}?immutable=1`, { readonly: true });
    db.query("select count(*) from sqlite_master").get();
    return db;
  } catch {
    return null;
  }
}

/** push every item. `list.push(...items)` overflows the stack at about a million items */
export function append<T>(list: T[], items: Iterable<T>): void {
  for (const x of items) list.push(x);
}

/** like openReadOnly, for a store that is one file: a file that is there and cannot be read is an error */
export function openStore(path: string): Database | null {
  const db = openReadOnly(path);
  if (!db && existsSync(path)) throw new Error("the file is there, but it is not a database that can be read");
  return db;
}

/** list files under a folder, recursive, that pass the filter. missing folder gives an empty list. */
export function walk(dir: string, keep: (path: string) => boolean): string[] {
  const out: string[] = [];
  if (!existsSync(dir)) return out;
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop()!;
    let names: string[];
    try {
      names = readdirSync(d);
    } catch {
      continue;
    }
    for (const name of names) {
      const p = join(d, name);
      let st;
      try {
        st = statSync(p);
      } catch {
        continue;
      }
      if (st.isDirectory()) stack.push(p);
      else if (keep(p)) out.push(p);
    }
  }
  return out;
}

/** read a .jsonl or .jsonl.zst file and call fn for each parsed line. bad lines are skipped. */
export async function eachJsonLine(path: string, fn: (row: any) => void): Promise<void> {
  let text: string;
  if (path.endsWith(".zst")) {
    const buf = await Bun.file(path).arrayBuffer();
    text = new TextDecoder().decode(Bun.zstdDecompressSync(new Uint8Array(buf)));
  } else {
    text = await Bun.file(path).text();
  }
  let start = 0;
  while (start < text.length) {
    let end = text.indexOf("\n", start);
    if (end === -1) end = text.length;
    if (end > start) {
      try {
        fn(JSON.parse(text.slice(start, end)));
      } catch {
        // skip a broken line
      }
    }
    start = end + 1;
  }
}

/** parse an iso string, unix seconds or unix ms into unix ms. returns 0 when it cannot. */
export function toMs(v: unknown): number {
  if (typeof v === "number") return v > 1e11 ? v : v * 1000;
  if (typeof v === "string") {
    const t = Date.parse(v);
    return Number.isNaN(t) ? 0 : t;
  }
  return 0;
}

export function countWords(text: string): number {
  const m = text.match(/\S+/g);
  return m ? m.length : 0;
}

/** print a short summary of a collect result. used by each collector's cli entry. */
export function summarize(r: {
  [k: string]: any;
}): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(r)) {
    out[k] = Array.isArray(v) && k !== "notes" ? v.length : v;
  }
  return out;
}

/** the default window: the given calendar year in the machine's local time zone. */
export function yearWindow(year: number): { from: number; to: number } {
  return { from: new Date(year, 0, 1).getTime(), to: new Date(year + 1, 0, 1).getTime() };
}
