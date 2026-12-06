// shared helpers for collectors. keep this small.
import { Database } from "bun:sqlite";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

/** open a sqlite database read-only. returns null when the file is missing or cannot be opened. */
export function openReadOnly(path: string): Database | null {
  if (!existsSync(path)) return null;
  try {
    const db = new Database(path, { readonly: true });
    db.exec("pragma query_only = on");
    // the open is lazy: read once, so a store that cannot be read fails here and not later
    db.query("select count(*) from sqlite_master").get();
    return db;
  } catch {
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
