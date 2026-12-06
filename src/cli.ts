#!/usr/bin/env bun
// agent-wrapped: reads every agent harness on this machine and builds one page.
// usage: bun run src/cli.ts [--year 2026] [--out out] [--demo] [--open]
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { aggregate } from "./aggregate/index.ts";
import { yearWindow } from "./collect/util.ts";
import { demoWrapped } from "./demo.ts";
import { buildSite } from "./site/build.ts";
import { emptyResult, type CollectResult, type Collector, type Harness, type T3Result } from "./types.ts";
import type { Wrapped } from "./wrapped.ts";

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const opt = (name: string, fallback: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1]! : fallback;
};

const year = Number(opt("year", String(new Date().getFullYear())));
const outDir = resolve(opt("out", "out"));
const log = (msg: string) => process.stderr.write(`${msg}\n`);

const COLLECTORS: Harness[] = ["claude-code", "codex", "cursor", "antigravity", "gemini-cli", "devin", "opencode"];

// a live store can refuse one read while its app writes to it. try again before giving up.
async function retry<T>(run: () => Promise<T>, tries = 4): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (err) {
      if (attempt >= tries) throw err;
      await Bun.sleep(400 * attempt);
    }
  }
}

async function collectAll(): Promise<Wrapped> {
  const window = yearWindow(year);
  const ctx = { home: homedir(), ...window, log: (m: string) => log(`  ${m}`) };
  const results: CollectResult[] = [];
  for (const name of COLLECTORS) {
    const started = Date.now();
    try {
      const mod = (await import(`./collect/${name}.ts`)) as { collect: Collector };
      const r = await retry(() => mod.collect(ctx));
      results.push(r);
      log(`${r.found ? "read" : "none"}  ${name.padEnd(12)} ${r.prompts.length} prompts, ${r.responses.length} responses, ${r.tools.length} tool calls  (${((Date.now() - started) / 1000).toFixed(1)}s)`);
    } catch (err) {
      // one broken store must not stop the others
      const r = emptyResult(name);
      r.notes.push(`could not read this store: ${(err as Error).message}`);
      results.push(r);
      log(`fail  ${name.padEnd(12)} ${(err as Error).message}`);
    }
  }
  let t3: T3Result | null = null;
  try {
    const started = Date.now();
    const mod = (await import("./collect/t3.ts")) as { collect: (c: typeof ctx) => Promise<T3Result> };
    t3 = await retry(() => mod.collect(ctx));
    log(`${t3.found ? "read" : "none"}  ${"t3".padEnd(12)} ${t3.threads.length} threads, ${t3.runs.length} runs, ${t3.subagents.length} subagents  (${((Date.now() - started) / 1000).toFixed(1)}s)`);
  } catch (err) {
    log(`fail  t3           ${(err as Error).message}`);
  }
  return aggregate({ year, ...window, home: homedir(), results, t3 });
}

const wrapped = flag("demo") ? demoWrapped(year) : await collectAll();
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, "wrapped.json"), JSON.stringify(wrapped));
const html = await buildSite(wrapped);
const page = join(outDir, "index.html");
writeFileSync(page, html);
log(`\nwrote ${page}`);
// little or no history: say it here too, so nobody opens a page they did not expect
if (wrapped.totals.prompts === 0) {
  const years = new Set<number>();
  for (const s of wrapped.meta.sources) {
    if (!s.found || !s.coverage) continue;
    for (let y = new Date(s.coverage.from).getFullYear(); y <= new Date(s.coverage.to).getFullYear(); y++) if (y !== year) years.add(y);
  }
  log(`no prompts from ${year} on this machine.`);
  log(years.size ? `the stores here hold history from ${[...years].sort().join(", ")}: try --year ${Math.max(...years)}` : "try --demo to see the story with sample data.");
} else if (wrapped.totals.prompts < 40) {
  log(`only ${wrapped.totals.prompts} prompts from ${year}: the story is short, and it grows as you use your agents.`);
}
if (flag("open")) Bun.spawn(["open", page]);
