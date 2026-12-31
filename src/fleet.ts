// more than one machine: each machine exports a bundle of reduced records, and one machine
// combines the bundles before it counts. counts such as active days, streaks and parallel
// sessions are only right when they are computed from the records of all machines together.
//
// a bundle holds times, counts, model names, tool names, project names, pull request links and
// the single words of each prompt in sorted order. it holds no prompt sentences, no command
// lines and no file paths.
import { projectResolver } from "./aggregate/index.ts";
import { digestPrompt, digestShell } from "./aggregate/digest.ts";
import { append } from "./collect/util.ts";
import type { Problem } from "./wrapped.ts";
import type { CollectResult, Harness, T3Result, T3Tool, ToolRec } from "./types.ts";

export const BUNDLE_FORMAT = 1;
const MARK_START = "@@agent-wrapped-bundle@@";
const MARK_END = "@@agent-wrapped-end@@";

export interface MachineInfo {
  name: string;
  /** process.platform of the machine: darwin, linux, ... */
  platform: string;
}

export interface Bundle {
  format: number;
  /** the version of the tool that wrote it */
  tool: string;
  machine: MachineInfo;
  year: number;
  from: number;
  to: number;
  exportedAt: number;
  results: CollectResult[];
  t3: T3Result | null;
  /** stores on that machine that could not be read. older versions do not write it */
  problems?: Problem[];
}

const pathKey = (path: string) => Bun.hash(path).toString(36);

function reduceTool<T extends ToolRec | T3Tool>(tool: T): T {
  const { command, filePath, ...rest } = tool;
  const out = rest as T;
  // some harnesses name a tool by the program it ran, with its path
  if (out.name.includes("/")) out.name = out.name.slice(out.name.lastIndexOf("/") + 1) || "other";
  out.name = out.name.slice(0, 60);
  if (tool.kind === "shell") out.shell = tool.shell ?? digestShell(command ?? "");
  // only the count of different edited files is used, so a hash of the path is enough
  if (tool.kind === "edit" && filePath) out.filePath = pathKey(filePath);
  return out;
}

/** strip everything the counts do not need. paths become project names here, on the machine that has the folders. */
export function reduce(results: CollectResult[], t3: T3Result | null, home: string): { results: CollectResult[]; t3: T3Result | null } {
  const project = projectResolver(t3, home);
  const noHome = (notes: string[]) => notes.map((n) => n.replaceAll(home, "~"));
  return {
    results: results.map((r) => ({
      ...r,
      notes: noHome(r.notes),
      sessions: r.sessions.map(({ cwd, repo: _repo, gitBranch: _branch, ...s }) => ({ ...s, project: s.project ?? project(cwd) })),
      prompts: r.prompts.map(({ text, ...p }) => ({ ...p, text: "", digest: p.digest ?? digestPrompt(text ?? "") })),
      tools: r.tools.map(reduceTool),
    })),
    t3: t3 && {
      ...t3,
      notes: noHome(t3.notes),
      threads: t3.threads.map(({ projectRoot: _root, ...t }) => t),
      userMessages: t3.userMessages.map(({ text, ...m }) => ({ ...m, digest: m.digest ?? (typeof text === "string" ? digestPrompt(text) : undefined) })),
      tools: t3.tools?.map(reduceTool),
    },
  };
}

export function makeBundle(input: { results: CollectResult[]; t3: T3Result | null; problems: Problem[]; home: string; machine: MachineInfo; tool: string; year: number; from: number; to: number }): Bundle {
  const reduced = reduce(input.results, input.t3, input.home);
  const problems = input.problems.map((p) => ({ name: p.name, why: p.why.replaceAll(input.home, "~") }));
  return { format: BUNDLE_FORMAT, tool: input.tool, machine: input.machine, year: input.year, from: input.from, to: input.to, exportedAt: Date.now(), ...reduced, problems };
}

/** the bytes of a bundle file: gzip of json */
export function encodeBundle(bundle: Bundle): Uint8Array {
  return Bun.gzipSync(new TextEncoder().encode(JSON.stringify(bundle)));
}

/** a bundle as text between two marker lines, so it survives a shell that prints other lines around it */
export function frameBundle(bundle: Bundle): string {
  return `\n${MARK_START}\n${Buffer.from(encodeBundle(bundle)).toString("base64")}\n${MARK_END}\n`;
}

/** read a bundle from a file's bytes or from framed text. throws with a plain message when it is not one. */
export function decodeBundle(bytes: Uint8Array): Bundle {
  let packed: Uint8Array<ArrayBuffer> = new Uint8Array(bytes);
  if (!(bytes[0] === 0x1f && bytes[1] === 0x8b)) {
    const text = new TextDecoder().decode(bytes);
    const a = text.indexOf(MARK_START);
    const b = text.indexOf(MARK_END, a + 1);
    if (a < 0 || b < 0) throw new Error("this is not an agent-wrapped export");
    packed = new Uint8Array(Buffer.from(text.slice(a + MARK_START.length, b).trim(), "base64"));
  }
  let bundle: Bundle;
  try {
    bundle = JSON.parse(new TextDecoder().decode(Bun.gunzipSync(packed)));
  } catch {
    throw new Error("the export is damaged or incomplete");
  }
  if (!bundle || !Array.isArray(bundle.results) || !bundle.machine?.name) throw new Error("this is not an agent-wrapped export");
  if (bundle.format !== BUNDLE_FORMAT) throw new Error(`the export has format ${bundle.format}, and this version reads format ${BUNDLE_FORMAT}: run the same version of agent-wrapped on every machine`);
  return bundle;
}

export interface Combined {
  results: CollectResult[];
  t3: T3Result | null;
  machines: MachineInfo[];
  /** session id -> index into machines */
  machineOf: Map<string, number>;
}

const union = (a: { from: number; to: number } | undefined, b: { from: number; to: number } | undefined) => (a && b ? { from: Math.min(a.from, b.from), to: Math.max(a.to, b.to) } : (a ?? b));

/**
 * put the bundles of several machines into one set of records.
 * a session or a t3 thread that two machines hold (a copied or synced store) is counted once:
 * a session comes from the machine that holds more of it, a thread from the first machine.
 */
export function combine(bundles: Bundle[], from: number, to: number): Combined {
  const machines: MachineInfo[] = [];
  for (const b of bundles) {
    let name = b.machine.name;
    for (let n = 2; machines.some((m) => m.name === name); n++) name = `${b.machine.name} ${n}`;
    machines.push({ name, platform: b.machine.platform });
  }
  const machineOf = new Map<string, number>();
  if (bundles.length === 1) return { results: bundles[0]!.results, t3: bundles[0]!.t3, machines, machineOf };

  const key = (h: string, id: string) => `${h}\u0000${id}`;
  // how much of each session each machine holds
  const weight = new Map<string, number[]>();
  bundles.forEach((b, bi) => {
    const add = (h: string, id: string, n: number) => {
      const k = key(h, id);
      let w = weight.get(k);
      if (!w) weight.set(k, (w = new Array<number>(bundles.length).fill(-1)));
      w[bi] = Math.max(0, w[bi]!) + n;
    };
    for (const r of b.results) {
      for (const s of r.sessions) add(s.harness, s.id, 0);
      for (const list of [r.prompts, r.responses, r.tools, r.spawns, r.interrupts]) for (const x of list) add(x.harness, x.sessionId, 1);
    }
  });
  const owner = new Map<string, number>();
  for (const [k, w] of weight) owner.set(k, w.indexOf(Math.max(...w)));

  const inWindow = (x: { ts: number }) => x.ts >= from && x.ts < to;
  const order: Harness[] = [];
  const byHarness = new Map<Harness, CollectResult>();
  bundles.forEach((b, bi) => {
    const mine = (x: { harness: string; sessionId: string }) => owner.get(key(x.harness, x.sessionId)) === bi;
    for (const r of b.results) {
      let out = byHarness.get(r.harness);
      if (!out) {
        byHarness.set(r.harness, (out = { harness: r.harness, found: false, sessions: [], prompts: [], responses: [], tools: [], spawns: [], interrupts: [], prs: [], notes: [] }));
        order.push(r.harness);
      }
      out.found ||= r.found;
      out.coverage = union(out.coverage, r.coverage);
      for (const note of r.notes) out.notes.push(`${machines[bi]!.name}: ${note}`);
      for (const s of r.sessions) {
        if (owner.get(key(s.harness, s.id)) !== bi) continue;
        out.sessions.push(s);
        machineOf.set(s.id, bi);
      }
      const take = <T extends { harness: string; sessionId: string; ts: number }>(from: T[], into: T[]) => {
        for (const x of from) {
          if (!mine(x) || !inWindow(x)) continue;
          into.push(x);
          if (!machineOf.has(x.sessionId)) machineOf.set(x.sessionId, bi);
        }
      };
      take(r.prompts, out.prompts);
      take(r.responses, out.responses);
      take(r.tools, out.tools);
      take(r.spawns, out.spawns);
      take(r.interrupts, out.interrupts);
      take(r.prs, out.prs);
    }
  });

  // t3: every thread belongs to the first machine that has it
  let t3: T3Result | null = null;
  const threadOwner = new Map<string, number>();
  const seenRuns = new Set<string>();
  const seenNative = new Set<string>();
  const seenSubs = new Set<string>();
  bundles.forEach((b, bi) => {
    const x = b.t3;
    if (!x) return;
    t3 ??= { found: false, threads: [], runs: [], subagents: [], prs: [], schedules: { total: 0, enabled: 0, runCount: 0 }, nativeSessions: [], userMessages: [], turns: [], tools: [], interrupts: [], notes: [] };
    const out: T3Result = t3;
    out.found ||= x.found;
    out.coverage = union(out.coverage, x.coverage);
    for (const note of x.notes) out.notes.push(`${machines[bi]!.name}: ${note}`);
    let newThreads = 0;
    for (const t of x.threads) {
      if (threadOwner.has(t.id)) continue;
      threadOwner.set(t.id, bi);
      out.threads.push(t);
      newThreads++;
    }
    // a record can name a thread that the thread list no longer has: the first machine with such a record owns it
    const mine = (threadId: string | undefined) => {
      if (!threadId) return true;
      if (!threadOwner.has(threadId)) threadOwner.set(threadId, bi);
      return threadOwner.get(threadId) === bi;
    };
    for (const run of x.runs) {
      if (!mine(run.threadId) || seenRuns.has(run.id)) continue;
      seenRuns.add(run.id);
      out.runs.push(run);
    }
    const subs = new Set<string>();
    for (const s of x.subagents) {
      const k = `${s.origin}\u0000${s.startedAt}\u0000${s.parentThreadId ?? ""}\u0000${s.childThreadId ?? ""}`;
      if (seenSubs.has(k)) continue;
      subs.add(k);
      out.subagents.push(s);
    }
    for (const k of subs) seenSubs.add(k);
    append(out.prs, x.prs.filter((p) => mine(p.threadId)));
    // schedules have no ids. a store that brings no new thread is a copy, so its schedules are known
    if (newThreads > 0 || x.threads.length === 0) {
      out.schedules.total += x.schedules.total;
      out.schedules.enabled += x.schedules.enabled;
      out.schedules.runCount += x.schedules.runCount;
    }
    for (const n of x.nativeSessions) {
      if (seenNative.has(n.nativeId)) continue;
      seenNative.add(n.nativeId);
      out.nativeSessions.push(n);
    }
    append(out.userMessages, x.userMessages.filter((m) => mine(m.threadId) && inWindow(m)));
    append(out.turns!, (x.turns ?? []).filter((m) => mine(m.threadId) && inWindow(m)));
    append(out.tools!, (x.tools ?? []).filter((m) => mine(m.threadId) && inWindow(m)));
    append(out.interrupts!, (x.interrupts ?? []).filter((m) => mine(m.threadId) && inWindow(m)));
  });
  // a session that only t3 knows belongs to the machine of that t3 store. the native store's
  // machine was set above and stays.
  bundles.forEach((b, bi) => {
    for (const n of b.t3?.nativeSessions ?? []) if (!machineOf.has(n.nativeId)) machineOf.set(n.nativeId, threadOwner.get(n.threadId) ?? bi);
    for (const t of b.t3?.threads ?? []) if (threadOwner.get(t.id) === bi) machineOf.set(`t3:${t.id}`, bi);
    for (const list of [b.t3?.userMessages, b.t3?.turns, b.t3?.tools, b.t3?.interrupts]) {
      for (const x of list ?? []) {
        const id = x.nativeId ?? `t3:${x.threadId}`;
        if (!machineOf.has(id)) machineOf.set(id, threadOwner.get(x.threadId) ?? bi);
      }
    }
  });

  return { results: order.map((h) => byHarness.get(h)!), t3, machines, machineOf };
}
