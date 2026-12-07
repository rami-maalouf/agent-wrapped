#!/usr/bin/env bun
// agent-wrapped: reads every agent harness on this machine and builds one page.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join, resolve } from "node:path";
import pkg from "../package.json";
import { aggregate } from "./aggregate/index.ts";
import { yearWindow } from "./collect/util.ts";
import { demoWrapped } from "./demo.ts";
import { combine, decodeBundle, encodeBundle, frameBundle, makeBundle, type Bundle } from "./fleet.ts";
import { buildSite } from "./site/build.ts";
import { emptyResult, type CollectResult, type Collector, type Harness, type T3Result } from "./types.ts";
import type { Wrapped } from "./wrapped.ts";

// how another machine runs this tool. the version tag makes every machine run the same code as
// this one: bunx keeps a copy of a package for some time, so a plain name can give an older copy.
// the variable lets a developer test code that is not published.
const REMOTE = process.env.AGENT_WRAPPED_REMOTE ?? `bunx github:rami-maalouf/agent-wrapped#v${pkg.version}`;

const HELP = `agent-wrapped ${pkg.version}
your year with coding agents, across every harness, as cards you can share.
everything is counted on your own machines. nothing is sent to any service.

usage: agent-wrapped [options]          build the page from this machine
       agent-wrapped export [options]   write this machine's counts to a file, for a page built on another machine
       agent-wrapped fleet              print the steps for an agent that must count all your machines

  --year <year>   the calendar year to count (default: this year)
  --out <folder>  where to write index.html and wrapped.json (default: ./agent-wrapped-<year>)
  --demo          build the page from invented sample data, not from your history
  --open          open the page when it is ready (the default in a terminal)
  --no-open       do not open the page
  --version       print the version
  --help          print this text

more than one machine:
  --ssh <host>    also count the machine at this ssh host. it needs bun. use the option once for each machine
  --with <file>   also count a file that "agent-wrapped export" wrote on another machine. use it once for each file

export:
  --name <name>   the name of this machine in the page (default: its host name)
  --out <file>    where to write the file (default: ./agent-wrapped-<year>-<name>.awr). "-" writes it to stdout
`;

const log = (msg: string) => process.stderr.write(`${msg}\n`);
const fail = (msg: string): never => {
  log(`${msg}\n`);
  log(HELP);
  process.exit(2);
};

const argv = process.argv.slice(2);
if (argv.includes("--help") || argv.includes("-h")) {
  process.stdout.write(HELP);
  process.exit(0);
}
if (argv.includes("--version") || argv.includes("-v")) {
  process.stdout.write(`${pkg.version}\n`);
  process.exit(0);
}
const command = argv[0] && !argv[0].startsWith("-") ? argv.shift()! : "build";
if (!["build", "export", "fleet"].includes(command)) fail(`unknown command: ${command}`);

const VALUES = ["year", "out", "with", "ssh", "name", "from", "to"];
const FLAGS = ["demo", "open", "no-open"];
const values = new Map<string, string[]>();
const flags = new Set<string>();
for (let i = 0; i < argv.length; i++) {
  const name = argv[i]!.startsWith("--") ? argv[i]!.slice(2) : "";
  if (VALUES.includes(name)) {
    const value = argv[++i];
    if (value === undefined) fail(`--${name} needs a value`);
    values.set(name, [...(values.get(name) ?? []), value!]);
  } else if (FLAGS.includes(name)) flags.add(name);
  else fail(`unknown option: ${argv[i]}`);
}
const flag = (name: string) => flags.has(name);
const opt = (name: string, fallback: string) => values.get(name)?.at(-1) ?? fallback;

const year = Number(opt("year", String(new Date().getFullYear())));
if (!Number.isInteger(year) || year < 2000 || year > 2100) fail(`--year needs a year such as ${new Date().getFullYear()}`);
// the window is this machine's calendar year. a machine reached with --ssh gets the same
// window as numbers, so a machine in another time zone counts the same hours.
const window = { from: Number(opt("from", String(yearWindow(year).from))), to: Number(opt("to", String(yearWindow(year).to))) };
if (!(window.from < window.to)) fail("--from and --to need times in unix milliseconds");
const machine = { name: (opt("name", "") || hostname().replace(/\.(local|lan|home)$/i, "") || "this machine").slice(0, 40), platform: process.platform as string };

if (command === "fleet") {
  process.stdout.write(`agent wrapped: steps for an agent that counts every machine of one person

goal: one page that counts ${year} across all the machines where this person runs coding agents.

1. list the machines. use what you can see: your own fleet or environment tools, the hosts in
   ~/.ssh/config, "tailscale status", machines on the local network that offer ssh. count only
   machines that belong to this person. ask the person when you are not sure that a machine is
   theirs, or when you find no other machine.
2. choose the machine where the person will look at the page. run step 4 there.
3. for each other machine, find how to reach it:
   a. the build machine reaches it with ssh and no password prompt: no step here. give it to
      step 4 as --ssh <host>.
   b. only you can reach it (a cloud sandbox, a linked environment): run this on it
        ${REMOTE} export --year ${year}
      and copy the .awr file that it names to the build machine, by a path that stays on this
      person's machines: scp through a machine that both reach, your own file transfer, or
      tailscale when both are in their tailnet. with tailscale, send it as
        tailscale file cp --name <name>.awr - <build machine>: < <file>
      (the mac app cannot read a file by its path) and receive it on the build machine with
        tailscale file get <folder>
      give it to step 4 as --with <file>.
   c. no path connects it to the build machine: leave the export file on it, do not use an
      outside service to move the file, and report it in step 5 with the one thing the person
      can do (for example: add the build machine's ssh key to it).
4. on the build machine run one command, with one option for each other machine:
     ${REMOTE} --year ${year} --ssh <host> --with <file> --open
5. tell the person: each machine that was counted, with its prompt count from the output. each
   machine that was not counted, and why. the path of index.html.

rules:
- each machine needs bun (https://bun.sh). when it is missing, ask before you install it.
- the tool only reads. do not change, move or delete any agent history.
- a .awr file holds counts, project names and single words, and no prompt text. it is still
  private: move it only between this person's machines, and delete each copy when the page is built.
- send nothing to any other service.
`);
  process.exit(0);
}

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

async function collectLocal(): Promise<{ results: CollectResult[]; t3: T3Result | null }> {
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
  return { results, t3 };
}

const localBundle = async (): Promise<Bundle> => makeBundle({ ...(await collectLocal()), home: homedir(), machine, tool: pkg.version, year, ...window });

if (command === "export") {
  if (flag("demo") || values.has("ssh") || values.has("with")) fail("export takes only --year, --name and --out");
  const bundle = await localBundle();
  const out = opt("out", `agent-wrapped-${year}-${machine.name.replace(/[^A-Za-z0-9._-]+/g, "-")}.awr`);
  if (out === "-") {
    process.stdout.write(frameBundle(bundle));
  } else {
    const file = resolve(out);
    writeFileSync(file, encodeBundle(bundle));
    log(`\nwrote ${file}`);
    log(`it holds counts, project names and single words from "${machine.name}". it holds no prompt text.`);
    log(`on the machine that builds the page: agent-wrapped --year ${year} --with <this file>`);
    process.stdout.write(`${file}\n`);
  }
  process.exit(0);
}

// --- other machines --------------------------------------------------------------
interface Remote {
  label: string;
  bundle?: Bundle;
  error?: string;
}

// runs the export on another machine and reads the bundle from its stdout
async function overSsh(host: string): Promise<Remote> {
  // the page shows the name the person typed, without the user part: me@mini -> mini
  const name = host.replace(/^.*@/, "").replace(/[^A-Za-z0-9._-]+/g, "-");
  // bun is often on a path that only an interactive shell sets
  const remote = `PATH="$HOME/.bun/bin:$HOME/.local/share/mise/shims:/opt/homebrew/bin:/usr/local/bin:$PATH"; export PATH; command -v bun >/dev/null 2>&1 || { echo "bun is not installed on this machine (https://bun.sh)" >&2; exit 127; }; ${REMOTE} export --year ${year} --from ${window.from} --to ${window.to} --name ${name} --out -`;
  try {
    const proc = Bun.spawn(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", host, remote], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).bytes(), new Response(proc.stderr).text(), proc.exited]);
    const lines = err.split("\n").map((l) => l.trimEnd()).filter(Boolean);
    if (code !== 0) return { label: host, error: lines.at(-1) ?? `ssh ended with code ${code}` };
    for (const l of lines) if (/^(read|none|fail) /.test(l)) log(`  [${host}] ${l}`);
    return { label: host, bundle: decodeBundle(out) };
  } catch (err) {
    return { label: host, error: (err as Error).message };
  }
}

function fromFile(path: string): Remote {
  try {
    return { label: path, bundle: decodeBundle(readFileSync(resolve(path))) };
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    return { label: path, error: e.code === "ENOENT" ? "no such file" : e.message };
  }
}

async function collectAll(): Promise<{ wrapped: Wrapped; missed: Remote[] }> {
  const hosts = values.get("ssh") ?? [];
  // a host that starts with "-" would be read by ssh as an option
  for (const h of hosts) if (!/^[A-Za-z0-9_][A-Za-z0-9._@:-]*$/.test(h)) fail(`--ssh needs a host name such as mini or me@10.0.0.5, not "${h}"`);
  // the other machines work while this one reads its own stores
  const pending = hosts.map((h) => overSsh(h));
  if (hosts.length) log(`asked ${hosts.length === 1 ? hosts[0] : `${hosts.length} machines`} over ssh. reading this machine:`);
  const bundles = [await localBundle()];
  const missed: Remote[] = [];
  for (const r of [...(values.get("with") ?? []).map(fromFile), ...(await Promise.all(pending))]) {
    if (r.bundle && r.bundle.year !== year) r.error = `it holds ${r.bundle.year}: export it again with --year ${year}`;
    if (r.error || !r.bundle) missed.push(r);
    else bundles.push(r.bundle);
  }
  const all = combine(bundles, window.from, window.to);
  const wrapped = aggregate({ year, ...window, home: homedir(), results: all.results, t3: all.t3, machines: all.machines, machineOf: all.machineOf });
  return { wrapped, missed };
}

if (flag("demo") && (values.has("ssh") || values.has("with"))) fail("--demo uses invented data: it takes no --ssh and no --with");
const outDir = resolve(opt("out", `agent-wrapped-${year}${flag("demo") ? "-demo" : ""}`));
const { wrapped, missed } = flag("demo") ? { wrapped: demoWrapped(year), missed: [] as Remote[] } : await collectAll();
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, "wrapped.json"), JSON.stringify(wrapped));
const html = await buildSite(wrapped);
const page = join(outDir, "index.html");
writeFileSync(page, html);
log(`\nwrote ${page}`);
if (wrapped.machines && !wrapped.meta.demo) {
  log(`counted on ${wrapped.machines.length} machines. nothing left your machines.`);
  const width = Math.max(...wrapped.machines.map((m) => m.name.length));
  for (const m of wrapped.machines) log(`  ${m.name.padEnd(width)}  ${m.prompts.toLocaleString("en-US")} prompts, ${m.share > 0 && m.share < 0.01 ? "<1" : Math.round(m.share * 100)}% of the tokens`);
} else if (!wrapped.meta.demo) log("counted on this machine. nothing was uploaded.");
for (const r of missed) log(`not counted: ${r.label}: ${r.error}`);
// little or no history: say it here too, so nobody opens a page they did not expect
if (wrapped.totals.prompts === 0) {
  const years = new Set<number>();
  for (const s of wrapped.meta.sources) {
    if (!s.found || !s.coverage) continue;
    for (let y = new Date(s.coverage.from).getFullYear(); y <= new Date(s.coverage.to).getFullYear(); y++) if (y !== year) years.add(y);
  }
  log(`no prompts from ${year} on ${wrapped.machines ? "these machines" : "this machine"}.`);
  log(years.size ? `the stores here hold history from ${[...years].sort().join(", ")}: try --year ${Math.max(...years)}` : "try --demo to see the story with sample data.");
} else if (wrapped.totals.prompts < 40) {
  log(`only ${wrapped.totals.prompts} prompts from ${year}: the story is short, and it grows as you use your agents.`);
}

// open the page for a person at a terminal. a script or an agent has to ask for it.
if (flag("open") || (!flag("no-open") && process.stdout.isTTY)) {
  const cmd = process.platform === "darwin" ? ["open", page] : process.platform === "win32" ? ["cmd", "/c", "start", "", page] : ["xdg-open", page];
  try {
    Bun.spawn(cmd, { stdout: "ignore", stderr: "ignore" });
  } catch {
    log("could not open the page: open the file above in a browser.");
  }
}
