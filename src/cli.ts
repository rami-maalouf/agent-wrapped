#!/usr/bin/env bun
// agent-wrapped: reads every agent harness on this machine and builds one page.
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import pkg from "../package.json";
import { HARNESS_NAMES, aggregate } from "./aggregate/index.ts";
import { yearWindow } from "./collect/util.ts";
import { demoWrapped } from "./demo.ts";
import { labData } from "./aggregate/lab.ts";
import { discover, localName, tailscaleBin, type Discovery, type Found } from "./discover.ts";
import { combine, decodeBundle, encodeBundle, frameBundle, makeBundle, type Bundle } from "./fleet.ts";
import { buildSite } from "./site/build.ts";
import { emptyResult, type CollectResult, type Collector, type Harness, type T3Result } from "./types.ts";
import type { Problem, Wrapped } from "./wrapped.ts";

// how another machine runs this tool. the version tag makes every machine run the same code as
// this one: bunx keeps a copy of a package for some time, so a plain name can give an older copy.
// the variable lets a developer test code that is not published.
const REMOTE = process.env.AGENT_WRAPPED_REMOTE ?? `bunx github:rami-maalouf/agent-wrapped#v${pkg.version}`;

const HELP = `agent-wrapped ${pkg.version}
your year with coding agents, across every harness, as cards you can share.
everything is counted on your own machines. nothing is sent to any service.

usage: agent-wrapped [options]          build the page from this machine
       agent-wrapped fleet              find your other machines, ask which ones to count, and build one page
       agent-wrapped discover           only list the other machines and how each one can be counted
       agent-wrapped export [options]   write this machine's counts to a file, for a page built on another machine

  --year <year>   the calendar year to count (default: this year, and in january the year that just ended)
  --out <folder>  where to write index.html and wrapped.json (default: ./agent-wrapped-<year>)
  --demo          build the page from invented sample data, not from your history
  --open          open the page when it is ready (the default in a terminal)
  --no-open       do not open the page
  --version       print the version
  --help          print this text

more than one machine:
  --ssh <host>    also count the machine at this ssh host. it needs bun. use the option once for each machine
  --with <file>   also count a file that "agent-wrapped export" wrote on another machine. use it once for each file
  --inbox         also count the files that other machines sent to this one with "export --send"

fleet and discover:
  --agent         fleet: print the steps for an agent and ask nothing (the default when no person is at the terminal)
  --json          discover: print the list as json

export:
  --name <name>   the name of this machine in the page (default: its host name)
  --out <file>    where to write the file (default: ./agent-wrapped-<year>-<name>.awr). "-" writes it to stdout
  --send <name>   send the counts to that machine of your tailnet with tailscale, and write no file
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
if (!["build", "export", "fleet", "discover"].includes(command)) fail(`unknown command: ${command}`);

const VALUES = ["year", "out", "with", "ssh", "name", "from", "to", "send"];
const FLAGS = ["demo", "open", "no-open", "inbox", "agent", "json"];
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

// in january "your year" is the one that just ended: the new one has a few days of history
const now = new Date();
const year = Number(opt("year", String(now.getMonth() === 0 ? now.getFullYear() - 1 : now.getFullYear())));
if (!Number.isInteger(year) || year < 2000 || year > 2100) fail(`--year needs a year such as ${new Date().getFullYear()}`);
// the window is this machine's calendar year. a machine reached with --ssh gets the same
// window as numbers, so a machine in another time zone counts the same hours.
const window = { from: Number(opt("from", String(yearWindow(year).from))), to: Number(opt("to", String(yearWindow(year).to))) };
if (!(window.from < window.to)) fail("--from and --to need times in unix milliseconds");
const machine = { name: (opt("name", "") || localName() || "this machine").slice(0, 40), platform: process.platform as string };

// --- finding the other machines -------------------------------------------------------
// the one line that makes a machine send its own counts here
const sendLine = (f: Found, d: Discovery) => `${REMOTE} export --year ${year} --name ${f.name.replace(/[^A-Za-z0-9._-]+/g, "-")}${d.self.tailscale ? ` --send ${d.self.tailscale}` : ""}`;

function describe(d: Discovery): string {
  const lines: string[] = [`this machine: ${d.self.name}`, ""];
  if (!d.machines.length) lines.push("found no other machine. looked in the ssh config, in tailscale and on the local network.");
  const width = Math.max(0, ...d.machines.map((m) => m.name.length));
  const row = (m: Found) => `  ${m.name.padEnd(width)}  ${m.why}${m.mine ? "" : " (the tailnet lists it under another user or a tag)"}  [${m.sources.join(", ")}]`;
  const group = (method: Found["method"], title: string, each: (m: Found) => string[]) => {
    const list = d.machines.filter((m) => m.method === method);
    if (!list.length) return;
    lines.push(title);
    for (const m of list) lines.push(row(m), ...each(m).map((l) => `      ${l}`));
    lines.push("");
  };
  group("ssh", "can be counted from here now:", (m) => [`add to the build:  --ssh ${m.ssh}`]);
  group("send", "can send its counts, when this one line runs on it:", (m) => [sendLine(m, d), d.self.tailscale ? "then add to the build:  --inbox" : "then move the .awr file here and add to the build:  --with <file>"]);
  group("none", "not possible now:", () => []);
  for (const n of d.notes) lines.push(`note: ${n}`);
  if (d.machines.length) lines.push("ask the person which of these machines are theirs before you read one.");
  return lines.join("\n");
}

if (command === "discover") {
  const d = await discover(homedir());
  if (flag("json")) {
    process.stdout.write(`${JSON.stringify({ ...d, machines: d.machines.map((m) => ({ ...m, run: m.method === "send" ? sendLine(m, d) : undefined, then: m.method === "ssh" ? `--ssh ${m.ssh}` : m.method === "send" ? (d.self.tailscale ? "--inbox" : "--with <file>") : undefined })) }, null, 2)}\n`);
  } else process.stdout.write(`${describe(d)}\n`);
  process.exit(0);
}

const person = !!process.stdin.isTTY && !!process.stdout.isTTY && !flag("agent");
if (command === "fleet" && !person) {
  process.stdout.write(`agent wrapped: steps for an agent that counts every machine of one person

goal: one page that counts ${year} across all the machines where this person runs coding agents.
do every step yourself. ask the person only where a step says ASK.

1. find the machines. on the machine where the person will look at the page (the build
   machine), run
     ${REMOTE} discover --json
   it reads the ssh config, tailscale and the local network, and it tests each machine. add the
   machines that only you can see: linked environments, cloud sandboxes, your own fleet tools.
2. ASK: show the person the full list, with how each machine would be read, and ask which
   machines are theirs and must be counted. read no machine before they answer.
3. for each machine they confirmed, use its "method" from step 1:
   - ssh: no step here. step 4 takes its "then" value.
   - send: its "run" value is one line that must run on that machine. run it there yourself with
     any access you have (a linked environment, a remote session). only when you have no access,
     ASK the person to run that one line on it.
   - none: read its "why". do what is possible with no change to the person's setup, and
     report the rest in step 5.
   a machine that step 1 did not list (a sandbox): run "${REMOTE} export --year ${year}"
   on it, bring the .awr file to the build machine by a path that stays on the person's
   machines, and give it to step 4 as --with <file>.
4. on the build machine run one command, with the "then" value of each machine:
     ${REMOTE} --year ${year} --ssh <host> --inbox --with <file> --open
5. tell the person: each machine that was counted, with its prompt count from the output. each
   machine that was not counted, and the one thing that would fix it. the path of index.html.

rules:
- ASK before you install something (bun, an ssh key), start tailscale or a vpn, or use a
  password. these change the person's setup. when you started tailscale, stop it again at the
  end. everything else, do yourself.
- the tool only reads. do not change, move or delete any agent history.
- a .awr file holds counts, project names, single words and very short prompts. it is still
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

async function collectLocal(): Promise<{ results: CollectResult[]; t3: T3Result | null; problems: Problem[] }> {
  const ctx = { home: homedir(), ...window, log: (m: string) => log(`  ${m}`) };
  const results: CollectResult[] = [];
  const problems: Problem[] = [];
  for (const name of COLLECTORS) {
    const started = Date.now();
    try {
      const mod = (await import(`./collect/${name}.ts`)) as { collect: Collector };
      const r = await retry(() => mod.collect(ctx));
      results.push(r);
      for (const why of r.problems ?? []) problems.push({ name: HARNESS_NAMES[name] ?? name, why });
      log(`${r.found ? "read" : "none"}  ${name.padEnd(12)} ${r.prompts.length} prompts, ${r.responses.length} responses, ${r.tools.length} tool calls  (${((Date.now() - started) / 1000).toFixed(1)}s)`);
    } catch (err) {
      // one broken store must not stop the others
      const r = emptyResult(name);
      r.notes.push(`could not read this store: ${(err as Error).message}`);
      results.push(r);
      problems.push({ name: HARNESS_NAMES[name] ?? name, why: (err as Error).message });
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
    problems.push({ name: HARNESS_NAMES.t3!, why: (err as Error).message });
    log(`fail  t3           ${(err as Error).message}`);
  }
  return { results, t3, problems };
}

const localBundle = async (): Promise<Bundle> => makeBundle({ ...(await collectLocal()), home: homedir(), machine, tool: pkg.version, year, ...window });

if (command === "export") {
  if (flag("demo") || flag("inbox") || values.has("ssh") || values.has("with")) fail("export takes only --year, --name, --out and --send");
  const target = opt("send", "");
  if (target && !/^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(target)) fail(`--send needs the tailscale name of a machine such as my-laptop, not "${target}"`);
  const bin = target ? tailscaleBin() : null;
  if (target && !bin) {
    log("--send uses tailscale, and tailscale is not installed on this machine.");
    process.exit(1);
  }
  const bundle = await localBundle();
  const fileName = `agent-wrapped-${year}-${machine.name.replace(/[^A-Za-z0-9._-]+/g, "-")}.awr`;
  const out = opt("out", fileName);
  if (target) {
    // the bytes go in on stdin: the tailscale app on a mac cannot read a file by its path
    const proc = Bun.spawn([bin!, "file", "cp", "--name", fileName, "-", `${target}:`], { stdin: encodeBundle(bundle), stdout: "pipe", stderr: "pipe" });
    const [err, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    if (code !== 0) {
      log(`\ncould not send to ${target}: ${err.trim().split("\n").at(-1) || `tailscale ended with code ${code}`}`);
      process.exit(1);
    }
    log(`\nsent the counts of "${machine.name}" to ${target} with tailscale. no file was written here.`);
    log(`on ${target}: agent-wrapped --year ${year} --inbox`);
  } else if (out === "-") {
    // the export is larger than a pipe holds, and process.exit drops what is still waiting. wait until
    // the reader has all of it.
    await Bun.write(Bun.stdout, frameBundle(bundle));
  } else {
    const file = resolve(out);
    writeFileSync(file, encodeBundle(bundle));
    log(`\nwrote ${file}`);
    log(`it holds counts, project names, single words and prompts of four words or fewer from "${machine.name}". it holds no longer prompt.`);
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

// tailscale keeps the files that other machines sent until this machine takes them. it gives all
// waiting files, so they go to their own folder and only the export files are used.
async function takeInbox(dir: string): Promise<Remote[]> {
  const bin = tailscaleBin();
  if (!bin) return [{ label: "--inbox", error: "tailscale is not installed on this machine" }];
  mkdirSync(dir, { recursive: true });
  const proc = Bun.spawn([bin, "file", "get", "--conflict=rename", dir], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [err, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  const got = readdirSync(dir);
  const files = got.filter((f) => f.endsWith(".awr"));
  const out = files.map((f) => fromFile(join(dir, f)));
  // the counts are in memory now: no copy of an export stays on disk
  for (const f of files) rmSync(join(dir, f));
  if (got.length === files.length) rmSync(dir, { recursive: true, force: true });
  else log(`tailscale also gave ${got.length - files.length} other waiting ${got.length - files.length === 1 ? "file" : "files"}: see ${dir}`);
  if (code !== 0 && !files.length) return [{ label: "--inbox", error: err.trim().split("\n").at(-1) || "tailscale gave no file" }];
  if (!files.length) return [{ label: "--inbox", error: "no machine has sent its counts yet" }];
  return out;
}

async function collectAll(hosts: string[], files: string[], inbox: string | null): Promise<Wrapped> {
  // a host that starts with "-" would be read by ssh as an option
  for (const h of hosts) if (!/^[A-Za-z0-9_][A-Za-z0-9._@:-]*$/.test(h)) fail(`--ssh needs a host name such as mini or me@10.0.0.5, not "${h}"`);
  // the other machines work while this one reads its own stores
  const pending = hosts.map((h) => overSsh(h));
  if (hosts.length) log(`asked ${hosts.length === 1 ? hosts[0] : `${hosts.length} machines`} over ssh. reading this machine:`);
  const bundles = [await localBundle()];
  const problems: Problem[] = [];
  for (const r of [...files.map(fromFile), ...(inbox ? await takeInbox(inbox) : []), ...(await Promise.all(pending))]) {
    if (r.bundle && r.bundle.year !== year) r.error = `it holds ${r.bundle.year}: export it again with --year ${year}`;
    if (r.error || !r.bundle) problems.push({ name: r.label, why: r.error ?? "it sent nothing" });
    else bundles.push(r.bundle);
  }
  for (const b of bundles) for (const p of b.problems ?? []) problems.push({ name: bundles.length > 1 ? `${p.name} on ${b.machine.name}` : p.name, why: p.why });
  const all = combine(bundles, window.from, window.to);
  const wrapped = aggregate({ year, ...window, home: homedir(), results: all.results, t3: all.t3, machines: all.machines, machineOf: all.machineOf });
  wrapped.lab = labData({ year, home: homedir(), results: all.results, t3: all.t3 });
  if (problems.length) wrapped.meta.problems = problems;
  return wrapped;
}

if (flag("demo") && (values.has("ssh") || values.has("with") || flag("inbox") || command === "fleet")) fail("--demo uses invented data: it takes no other machine");
const outDir = resolve(opt("out", `agent-wrapped-${year}${flag("demo") ? "-demo" : ""}`));
const plan = { hosts: values.get("ssh") ?? [], files: values.get("with") ?? [], inbox: flag("inbox") };

// --- fleet, with a person at the terminal: find, confirm, then count ---------------------
let tailscaleStarted = false;
if (command === "fleet") {
  const ask = createInterface({ input: process.stdin, output: process.stderr });
  log("looking for your other machines (ssh config, tailscale, local network)...\n");
  let d = await discover(homedir());
  // tailscale that is off stays off, unless the person says yes. it goes off again at the end.
  if (d.tailscale === "stopped") {
    const yes = (await ask.question("tailscale is installed but it is off. turn it on for this run, and off again after? y = yes, enter = no: ")).trim().toLowerCase();
    if (yes === "y" || yes === "yes") {
      const up = Bun.spawnSync([tailscaleBin()!, "up"], { stdout: "ignore", stderr: "pipe" });
      if (up.exitCode === 0) {
        tailscaleStarted = true;
        await Bun.sleep(2500);
        d = await discover(homedir());
      } else log(`could not turn tailscale on: ${up.stderr.toString().trim().split("\n").at(-1)}`);
    }
    log("");
  } else for (const n of d.notes) log(`note: ${n}`);
  if (!d.machines.length) {
    log("found no other machine. to add one by hand, see --ssh and --with in --help.");
    log("building the page from this machine.\n");
  } else {
    const usable = (m: Found) => m.method !== "none";
    // marked from the start: machines that can be counted, are yours, and have agent history
    const marked = new Set(d.machines.filter((m) => usable(m) && m.mine && m.stores !== 0).map((m) => m.name));
    const width = Math.max(...d.machines.map((m) => m.name.length));
    for (;;) {
      d.machines.forEach((m, k) => log(`  ${String(k + 1).padStart(2)} ${usable(m) ? (marked.has(m.name) ? "[x]" : "[ ]") : " - "} ${m.name.padEnd(width)}  ${m.why}${m.mine ? "" : " (another user or a tag in the tailnet)"}`));
      const answer = (await ask.question("\ncount the machines marked [x]? enter = yes. a number changes a mark (for example: 2 3). q = stop: ")).trim().toLowerCase();
      if (answer === "q") process.exit(0);
      if (!answer || answer === "y" || answer === "yes") break;
      for (const part of answer.split(/[\s,]+/)) {
        const m = d.machines[Number(part) - 1];
        if (!m) log(`"${part}" is not a number from the list. to leave a machine out, type its number.`);
        else if (!usable(m)) log(`${m.name} cannot be counted: ${m.why}`);
        if (!m || !usable(m)) continue;
        if (marked.has(m.name)) marked.delete(m.name);
        else marked.add(m.name);
      }
      log("");
    }
    const chosen = d.machines.filter((m) => marked.has(m.name));
    plan.hosts.push(...chosen.filter((m) => m.method === "ssh").map((m) => m.ssh!));
    const senders = chosen.filter((m) => m.method === "send");
    if (senders.length) {
      log(`\n${senders.length === 1 ? "one machine" : `${senders.length} machines`} cannot be read from here. run one line on ${senders.length === 1 ? "it" : "each"}:`);
      for (const m of senders) log(`\n  on ${m.name}:\n    ${sendLine(m, d)}`);
      if (d.self.tailscale) {
        await ask.question("\npress enter when that is done (or now, to build without them): ");
        plan.inbox = true;
      } else {
        const typed = (await ask.question("\nmove each .awr file to this machine, then type the paths with spaces between them (enter = build without them): ")).trim();
        if (typed) plan.files.push(...typed.split(/\s+/));
      }
    }
    log("");
  }
  ask.close();
}

const wrapped = flag("demo") ? demoWrapped(year) : await collectAll(plan.hosts, plan.files, plan.inbox ? join(outDir, "received") : null);
if (tailscaleStarted) {
  Bun.spawnSync([tailscaleBin()!, "down"], { stdout: "ignore", stderr: "ignore" });
  log("tailscale is off again.");
}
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
for (const p of wrapped.meta.problems ?? []) log(`not counted: ${p.name}: ${p.why}`);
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
  log(`only ${wrapped.totals.prompts} ${wrapped.totals.prompts === 1 ? "prompt" : "prompts"} from ${year}: the story is short, and it grows as you use your agents.`);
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
