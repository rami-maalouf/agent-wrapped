// the metrics behind the cards of the page: pure functions over the collectors' records.
// the rules for what counts (prompts, tools, spawns, projects, live sessions) are the same as in
// src/aggregate/index.ts, so every total here matches the rest of wrapped.json.
//
// nothing here keeps prompt text, command lines or file paths. the output holds counts, dates,
// model names, tool names, project folder names, single words and repeated prompts of four words or fewer.
import { HARNESS_NAMES, isProject, projectResolver } from "./index.ts";
import { BUILTIN, MAX_TYPED_WORDS, digestPrompt, digestShell } from "./digest.ts";
import { harnessOfProvider, mergeT3 } from "./merge.ts";
import { modelInfo } from "./models.ts";
import { listPriceCost } from "./cost.ts";
import type { CollectResult, PromptDigest, T3Result, ToolKind } from "../types.ts";

// the same limits as the aggregator: a session is live while its events are at most 5 minutes apart
const GAP_MS = 5 * 60_000;
const TAIL_MS = 30_000;
const RUN_CAP_MS = 12 * 3_600_000;
/** a silent gap longer than this inside a turn is a sleeping laptop or a wait for the human: it is not counted */
export const TURN_GAP_MS = 15 * 60_000;
/** the window around the peak moment of parallel work */
export const PEAK_WINDOW_MIN = 180;
/** for the first and last prompt of a day, a day runs from 05:00 to 05:00 */
export const DAY_START_HOUR = 5;

const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;
const MONTHS = 12;

export interface LabInput {
  year: number;
  home: string;
  /** the collectors' results, before the t3 merge */
  results: CollectResult[];
  t3: T3Result | null;
}

export interface NameN {
  name: string;
  n: number;
}

// --- small helpers -------------------------------------------------------------------
const pad = (n: number) => String(n).padStart(2, "0");
const dayKey = (ts: number) => {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
const clock = (ts: number) => {
  const d = new Date(ts);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
const bump = <K>(map: Map<K, number>, key: K, by = 1) => map.set(key, (map.get(key) ?? 0) + by);
const top = (map: Map<string, number>, n: number): NameN[] =>
  [...map.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .slice(0, n)
    .map(([name, count]) => ({ name, n: count }));
const topKey = (map: Map<string, number>): string | null => top(map, 1)[0]?.name ?? null;
const zeros = (n: number) => new Array<number>(n).fill(0);
const round = (x: number, digits = 1) => {
  const f = 10 ** digits;
  return Math.round(x * f) / f;
};
const ratio = (a: number, b: number, digits = 4) => (b ? round(a / b, digits) : 0);
const median = (sorted: number[]) => (sorted.length ? sorted[Math.floor(sorted.length / 2)]! : 0);
const sum = (list: number[]) => list.reduce((a, b) => a + b, 0);

interface Tok {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
  fresh: number;
  responses: number;
}
const newTok = (): Tok => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, fresh: 0, responses: 0 });
const addTok = (t: Tok, r: { input: number; output: number; cacheRead: number; cacheWrite: number }) => {
  t.input += r.input;
  t.output += r.output;
  t.cacheRead += r.cacheRead;
  t.cacheWrite += r.cacheWrite;
  t.total += r.input + r.output + r.cacheRead + r.cacheWrite;
  t.fresh += r.input + r.output + r.cacheWrite;
  t.responses++;
};

// --- the prepared records ---------------------------------------------------------------
interface Stamp {
  ts: number;
  /** day of the year, 0 = jan 1 */
  di: number;
  /** month, 0 = january */
  mo: number;
  /** local hour */
  hr: number;
  /** weekday, 0 = monday */
  wd: number;
  /** week of the year, 0 = the 7 days from jan 1 */
  wk: number;
}
interface Base extends Stamp {
  harness: string;
  /** harness + native session id */
  key: string;
  /** the conversation: the t3 thread when t3 started the session, else the session itself */
  conv: string;
  project: string | null;
}
interface PromptEv extends Base {
  dg: PromptDigest;
  /** the first word of the prompt, when the text is on this machine */
  opener: string | null;
}
interface ResponseEv extends Base {
  /** canonical model id, or null when the store has no model for the response */
  model: string | null;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
  fresh: number;
  textWords: number;
  /** true when the session was started by an agent */
  sub: boolean;
}
interface ToolEv extends Base {
  name: string;
  kind: ToolKind;
  programs: string[];
  commit: boolean;
  push: boolean;
  mcpServer: string | null;
  skill: string | null;
  filePath: string | null;
  linesAdded: number;
  linesRemoved: number;
  error: boolean;
}
interface StartEv extends Stamp {
  harness: string;
  /** the conversation that started the agent */
  parent: string;
  /** the conversation of the agent, when the store links it */
  child: string | null;
  type: string | null;
  native: boolean;
  parentModel: string | null;
  childModel: string | null;
}
interface ConvInfo {
  harness: string;
  isSubagent: boolean;
  project: string | null;
  /** the label of the model with the most responses */
  model: string;
}

interface Prepared {
  year: number;
  yearStart: number;
  daysInYear: number;
  weekCount: number;
  dataThrough: number;
  /** day of the year of the last record */
  lastDay: number;
  dayDate: (i: number) => string;
  prompts: PromptEv[];
  /** answers that the human clicked. they are not prompts, but each one ends a run and starts the next */
  clicks: PromptEv[];
  responses: ResponseEv[];
  tools: ToolEv[];
  starts: StartEv[];
  interrupts: (Stamp & { harness: string })[];
  prs: (Stamp & { url: string; project: string | null; inYear: boolean })[];
  conv: (id: string) => ConvInfo;
  parentOf: Map<string, string>;
  /** [start, end] spans of every conversation, merged, as the aggregator builds them */
  spans: Map<string, [number, number][]>;
}

function prepare(input: LabInput): Prepared {
  const { year, home, t3 } = input;
  const merged = mergeT3(input.results, t3);
  const results = merged.results;
  const yearStart = new Date(year, 0, 1).getTime();
  const daysInYear = Math.round((new Date(year + 1, 0, 1).getTime() - yearStart) / DAY_MS);
  const weekCount = Math.ceil(daysInYear / 7);
  const stamp = (ts: number): Stamp => {
    const d = new Date(ts);
    const di = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() - yearStart) / DAY_MS);
    const wk = Math.min(weekCount - 1, Math.max(0, Math.floor((ts - yearStart) / WEEK_MS)));
    return { ts, di: Math.min(daysInYear - 1, Math.max(0, di)), mo: d.getMonth(), hr: d.getHours(), wd: (d.getDay() + 6) % 7, wk };
  };

  const t3Thread = new Map((t3?.threads ?? []).map((t) => [t.id, t]));
  const threadOf = merged.threadOf;
  const localProject = projectResolver(t3, home);
  const K = (h: string, id: string) => `${h}\u0000${id}`;
  const convOf = (h: string, id: string) => {
    const thread = threadOf.get(id);
    return thread ? `t3\u0000${thread}` : K(h, id);
  };

  // sessions: project, subagent mark, and who started whom
  const sessionProject = new Map<string, string>();
  const sessionSub = new Map<string, boolean>();
  const convKeys = new Map<string, Set<string>>();
  const convHarness = new Map<string, string>();
  const parentOf = new Map<string, string>();
  const link = (child: string, parent: string) => {
    if (child !== parent && !parentOf.has(child)) parentOf.set(child, parent);
  };
  const seen = (h: string, id: string) => {
    const c = convOf(h, id);
    let keys = convKeys.get(c);
    if (!keys) convKeys.set(c, (keys = new Set()));
    keys.add(K(h, id));
    if (!convHarness.has(c)) convHarness.set(c, h);
    return c;
  };
  for (const r of results) {
    for (const s of r.sessions) {
      const k = K(s.harness, s.id);
      const c = seen(s.harness, s.id);
      sessionSub.set(k, !!s.isSubagent);
      const thread = t3Thread.get(threadOf.get(s.id) ?? "");
      const project = thread?.project ?? s.project ?? localProject(s.cwd);
      if (project) sessionProject.set(k, project);
      if (s.parentId) link(c, convOf(s.harness, s.parentId));
    }
  }

  // starts of agents, counted as the aggregator counts them: t3's list replaces the native
  // records of the sessions t3 started, from the day t3 began to list them
  const t3Subs = t3?.subagents ?? [];
  const appOwned = (origin: string) => /app.?owned/i.test(origin);
  const t3NativeFrom = t3Subs.filter((s) => !appOwned(s.origin)).reduce((a, s) => Math.min(a, s.startedAt), Infinity);
  for (const r of results) for (const s of r.spawns) if (s.childSessionId) link(convOf(s.harness, s.childSessionId), convOf(s.harness, s.sessionId));
  for (const s of t3Subs) if (s.childThreadId && s.parentThreadId) link(`t3\u0000${s.childThreadId}`, `t3\u0000${s.parentThreadId}`);

  // a project: the aggregator's rule first, then the project of the conversation that started this one
  const convProjectCache = new Map<string, string | null>();
  const ownConvProject = (c: string): string | null => {
    for (const k of convKeys.get(c) ?? []) {
      const p = sessionProject.get(k);
      if (p) return p;
    }
    return c.startsWith("t3\u0000") ? (t3Thread.get(c.slice(3))?.project ?? null) : null;
  };
  const convProject = (c: string): string | null => {
    const hit = convProjectCache.get(c);
    if (hit !== undefined) return hit;
    let cur: string | undefined = c;
    let found: string | null = null;
    for (let depth = 0; cur && depth < 10 && !found; depth++) {
      found = ownConvProject(cur);
      cur = parentOf.get(cur);
    }
    convProjectCache.set(c, found);
    return found;
  };
  const projectOf = (h: string, id: string): string | null => sessionProject.get(K(h, id)) ?? t3Thread.get(threadOf.get(id) ?? "")?.project ?? convProject(convOf(h, id));

  let dataThrough = yearStart;
  const base = (h: string, id: string, ts: number): Base => ({ ...stamp(ts), harness: h, key: K(h, id), conv: seen(h, id), project: projectOf(h, id) });

  // --- prompts ---
  const prompts: PromptEv[] = [];
  const clicks: PromptEv[] = [];
  for (const r of results) {
    for (const p of r.prompts) {
      const dg = p.digest ?? digestPrompt(p.text ?? "");
      if (dg.builtin) continue;
      dataThrough = Math.max(dataThrough, p.ts);
      if (p.click) {
        clicks.push({ ...base(p.harness, p.sessionId, p.ts), dg, opener: null });
        continue;
      }
      // the first word, by the same rule that keeps commands and mentions out of the favorites
      let opener: string | null = null;
      const text = (p.text ?? "").trim();
      if (text && dg.wc <= MAX_TYPED_WORDS && !/^[\/$@]/.test(text)) opener = text.toLowerCase().match(/^[^a-z0-9]*([a-z][a-z']{0,17})(?![a-z0-9'])/)?.[1] ?? null;
      prompts.push({ ...base(p.harness, p.sessionId, p.ts), dg, opener });
    }
  }

  // --- responses ---
  const responses: ResponseEv[] = [];
  const keyModels = new Map<string, Map<string, number>>();
  const lastModel = new Map<string, string>();
  const convResponses = new Map<string, Map<string, number>>();
  for (const r of results) {
    for (const x of r.responses) {
      dataThrough = Math.max(dataThrough, x.ts);
      const b = base(x.harness, x.sessionId, x.ts);
      bump(convResponses.get(b.conv) ?? convResponses.set(b.conv, new Map()).get(b.conv)!, x.harness);
      const model = x.model ? modelInfo(x.model).id : null;
      if (model) {
        let m = keyModels.get(b.key);
        if (!m) keyModels.set(b.key, (m = new Map()));
        bump(m, model);
        lastModel.set(b.key, model);
      }
      const input = x.input ?? 0;
      const output = x.output ?? 0;
      const cacheRead = x.cacheRead ?? 0;
      const cacheWrite = x.cacheWrite ?? 0;
      responses.push({ ...b, model, input, output, cacheRead, cacheWrite, total: input + output + cacheRead + cacheWrite, fresh: input + output + cacheWrite, textWords: x.textWords ?? 0, sub: sessionSub.get(b.key) ?? false });
    }
  }

  // --- tools ---
  const tools: ToolEv[] = [];
  for (const r of results) {
    for (const t of r.tools) {
      if (t.kind === "skill" && BUILTIN.has((t.skill ?? "").replace(/^\//, "").toLowerCase())) continue;
      const sh = t.kind === "shell" ? (t.shell ?? digestShell(t.command ?? "")) : null;
      // some harnesses name a tool by the program it ran, with its path: keep the last part only
      let name = t.name.includes("/") ? t.name.slice(t.name.lastIndexOf("/") + 1) || "other" : t.name;
      name = name.slice(0, 60);
      tools.push({
        ...base(t.harness, t.sessionId, t.ts),
        name,
        kind: t.kind,
        programs: sh?.programs ?? [],
        commit: sh?.commit ?? false,
        push: sh?.push ?? false,
        mcpServer: t.kind === "mcp" && t.mcpServer ? t.mcpServer.replace(/^claude_ai_/, "").replace(/_/g, " ") : null,
        skill: t.kind === "skill" && t.skill ? t.skill.replace(/^\//, "") : null,
        filePath: t.kind === "edit" ? (t.filePath ?? null) : null,
        linesAdded: t.kind === "edit" ? (t.linesAdded ?? 0) : 0,
        linesRemoved: t.kind === "edit" ? (t.linesRemoved ?? 0) : 0,
        error: !!t.error,
      });
    }
  }

  // --- starts of agents ---
  const starts: StartEv[] = [];
  const nativeSpawnTimes: { h: string; id: string; ts: number }[] = [];
  for (const r of results) {
    for (const s of r.spawns) {
      if (merged.owned.has(s.sessionId) && s.ts >= t3NativeFrom) continue;
      nativeSpawnTimes.push({ h: s.harness, id: s.sessionId, ts: s.ts });
      starts.push({
        ...stamp(s.ts),
        harness: s.harness,
        parent: seen(s.harness, s.sessionId),
        child: s.childSessionId ? convOf(s.harness, s.childSessionId) : null,
        type: s.childType ?? null,
        native: true,
        parentModel: s.parentModel ?? lastModel.get(K(s.harness, s.sessionId)) ?? null,
        childModel: s.childModel ?? null,
      });
    }
  }
  for (const s of t3Subs) {
    const parent = `t3\u0000${s.parentThreadId ?? ""}`;
    const h = harnessOfProvider(s.parentProvider) ?? convHarness.get(parent) ?? "t3";
    if (!convHarness.has(parent)) convHarness.set(parent, h);
    starts.push({ ...stamp(s.startedAt), harness: h, parent, child: s.childThreadId ? `t3\u0000${s.childThreadId}` : null, type: null, native: !appOwned(s.origin), parentModel: s.parentModel ?? null, childModel: s.childModel ?? null });
  }

  // --- interrupts and pull requests ---
  const interrupts = results.flatMap((r) => r.interrupts.map((i) => ({ ...stamp(i.ts), harness: i.harness as string })));
  const prFirst = new Map<string, { ts: number; project: string | null }>();
  const addPr = (url: string, ts: number, project: string | null) => {
    const hit = prFirst.get(url);
    if (!hit) prFirst.set(url, { ts, project });
    else {
      if (ts < hit.ts) hit.ts = ts;
      hit.project ??= project;
    }
  };
  for (const p of t3?.prs ?? []) addPr(p.url, p.ts, t3Thread.get(p.threadId)?.project ?? null);
  for (const r of results) for (const p of r.prs) addPr(p.url, p.ts, projectOf(p.harness, p.sessionId));
  const yearEnd = new Date(year + 1, 0, 1).getTime();
  const prs = [...prFirst.entries()].map(([url, p]) => ({ ...stamp(p.ts), url, project: p.project, inYear: p.ts >= yearStart && p.ts < yearEnd }));

  // --- live spans: the aggregator's rule ---
  // every prompt, response, tool call and counted native spawn is an event of its session.
  // sessions of one t3 thread form one conversation, and t3's run times add exact spans to it.
  const times = new Map<string, number[]>();
  const keyConv = new Map<string, string>();
  const touch = (key: string, conv: string, ts: number) => {
    let arr = times.get(key);
    if (!arr) {
      times.set(key, (arr = []));
      keyConv.set(key, conv);
    }
    arr.push(ts);
  };
  for (const x of prompts) touch(x.key, x.conv, x.ts);
  for (const x of responses) touch(x.key, x.conv, x.ts);
  for (const x of tools) touch(x.key, x.conv, x.ts);
  for (const s of nativeSpawnTimes) touch(K(s.h, s.id), seen(s.h, s.id), s.ts);
  const rawSpans = new Map<string, [number, number][]>();
  for (const [key, list] of times) {
    list.sort((a, b) => a - b);
    const c = keyConv.get(key)!;
    let out = rawSpans.get(c);
    if (!out) rawSpans.set(c, (out = []));
    let start = list[0]!;
    let prev = start;
    for (let i = 1; i < list.length; i++) {
      const t = list[i]!;
      if (t - prev > GAP_MS) {
        out.push([start, prev + TAIL_MS]);
        start = t;
      }
      prev = t;
    }
    out.push([start, prev + TAIL_MS]);
  }
  for (const run of t3?.runs ?? []) {
    const a = run.startedAt ?? run.requestedAt;
    const b = run.completedAt;
    if (!(b && b > a && b - a < RUN_CAP_MS)) continue;
    const c = `t3\u0000${run.threadId}`;
    if (!convHarness.has(c)) convHarness.set(c, harnessOfProvider(run.provider) ?? "t3");
    let list = rawSpans.get(c);
    if (!list) rawSpans.set(c, (list = []));
    list.push([a, b]);
  }
  const spans = new Map<string, [number, number][]>();
  for (const [c, list] of rawSpans) {
    list.sort((x, y) => x[0] - y[0]);
    const out: [number, number][] = [];
    for (const span of list) {
      const cur = out[out.length - 1];
      if (cur && span[0] <= cur[1]) cur[1] = Math.max(cur[1], span[1]);
      else out.push([span[0], span[1]]);
    }
    spans.set(c, out);
  }

  // --- what is known about a conversation ---
  const convCache = new Map<string, ConvInfo>();
  const conv = (c: string): ConvInfo => {
    let info = convCache.get(c);
    if (info) return info;
    const keys = [...(convKeys.get(c) ?? [])];
    const counts = new Map<string, number>();
    for (const k of keys) for (const [m, n] of keyModels.get(k) ?? []) bump(counts, m, n);
    const model = topKey(counts);
    const marks = keys.filter((k) => sessionSub.has(k)).map((k) => sessionSub.get(k)!);
    const thread = c.startsWith("t3\u0000") ? t3Thread.get(c.slice(3)) : undefined;
    info = {
      // a t3 thread can hold sessions of two harnesses: the one with the most responses names it
      harness: topKey(convResponses.get(c) ?? new Map()) ?? convHarness.get(c) ?? "t3",
      isSubagent: marks.length ? marks.every(Boolean) : !!thread?.isChild,
      project: isProject(convProject(c)) ? convProject(c) : null,
      model: model ? modelInfo(model).label : "",
    };
    convCache.set(c, info);
    return info;
  };

  const dayDate = (i: number) => dayKey(yearStart + i * DAY_MS + DAY_MS / 2);
  return { year, yearStart, daysInYear, weekCount, dataThrough, lastDay: stamp(dataThrough).di, dayDate, prompts, clicks, responses, tools, starts, interrupts, prs, conv, parentOf, spans };
}

const harnessName = (id: string) => HARNESS_NAMES[id] ?? id;
const label = (id: string) => modelInfo(id).label;

// --- tokens ----------------------------------------------------------------------------
function tokens(p: Prepared) {
  const all = newTok();
  const byModel = new Map<string, Tok>();
  const byHarness = new Map<string, Tok>();
  const byProject = new Map<string, Tok>();
  const noModel = newTok();
  const noProject = newTok();
  const main = newTok();
  const sub = newTok();
  const month = { total: zeros(MONTHS), input: zeros(MONTHS), output: zeros(MONTHS), cacheRead: zeros(MONTHS), cacheWrite: zeros(MONTHS), fresh: zeros(MONTHS) };
  const modelMonth = new Map<string, number[]>();
  const get = (map: Map<string, Tok>, key: string) => map.get(key) ?? map.set(key, newTok()).get(key)!;
  for (const x of p.responses) {
    addTok(all, x);
    addTok(get(byHarness, x.harness), x);
    addTok(x.sub ? sub : main, x);
    if (x.model) {
      addTok(get(byModel, x.model), x);
      (modelMonth.get(x.model) ?? modelMonth.set(x.model, zeros(MONTHS)).get(x.model)!)[x.mo]! += x.total;
    } else addTok(noModel, x);
    if (isProject(x.project)) addTok(get(byProject, x.project), x);
    else addTok(noProject, x);
    month.total[x.mo]! += x.total;
    month.input[x.mo]! += x.input;
    month.output[x.mo]! += x.output;
    month.cacheRead[x.mo]! += x.cacheRead;
    month.cacheWrite[x.mo]! += x.cacheWrite;
    month.fresh[x.mo]! += x.fresh;
  }
  const models = [...byModel.entries()].sort((a, b) => b[1].total - a[1].total);
  const top6 = models.slice(0, 6).map(([id]) => id);
  const other = zeros(MONTHS);
  for (const [id, values] of modelMonth) if (!top6.includes(id)) values.forEach((v, i) => (other[i]! += v));
  const shape = (t: Tok) => ({ total: t.total, input: t.input, output: t.output, cacheRead: t.cacheRead, cacheWrite: t.cacheWrite, fresh: t.fresh, responses: t.responses });
  return {
    total: all.total,
    input: all.input,
    output: all.output,
    cacheRead: all.cacheRead,
    cacheWrite: all.cacheWrite,
    fresh: all.fresh,
    /** share of all tokens that are cache reads */
    cacheReadShare: ratio(all.cacheRead, all.total),
    byModel: models.map(([id, t]) => ({ id, label: label(id), vendor: modelInfo(id).vendor, ...shape(t), share: ratio(t.total, all.total), freshShare: ratio(t.fresh, all.fresh) })),
    noModel: shape(noModel),
    byHarness: [...byHarness.entries()].sort((a, b) => b[1].total - a[1].total).map(([id, t]) => ({ id, name: harnessName(id), ...shape(t), share: ratio(t.total, all.total) })),
    byProject: [...byProject.entries()].sort((a, b) => b[1].total - a[1].total).slice(0, 12).map(([name, t]) => ({ name, ...shape(t), share: ratio(t.total, all.total) })),
    noProject: shape(noProject),
    byMonth: month,
    byMonthModel: { series: top6.map((id) => ({ id, label: label(id), vendor: modelInfo(id).vendor, values: modelMonth.get(id)! })), other },
    main: shape(main),
    subagent: shape(sub),
  };
}

// --- eras ------------------------------------------------------------------------------
function eras(p: Prepared) {
  const W = p.weekCount;
  const lastWeek = Math.min(W - 1, Math.max(0, Math.floor((p.dataThrough - p.yearStart) / WEEK_MS)));
  const weekStarts = Array.from({ length: W }, (_, i) => p.dayDate(i * 7));
  // the last day of a week that has data
  const weekEnd = (i: number) => p.dayDate(Math.min(i * 7 + 6, p.lastDay));

  const m = new Map<string, { responses: number[]; tokens: number[]; total: number; count: number; first: number; last: number; months: Set<number> }>();
  const h = new Map<string, { responses: number[]; tokens: number[]; prompts: number[]; total: number }>();
  const harness = (id: string) => h.get(id) ?? h.set(id, { responses: zeros(W), tokens: zeros(W), prompts: zeros(W), total: 0 }).get(id)!;
  const vendorMonth = new Map<string, number[]>();
  const monthTotal = zeros(MONTHS);
  const monthModels: Set<string>[] = Array.from({ length: MONTHS }, () => new Set());
  const monthModelTokens: Map<string, number>[] = Array.from({ length: MONTHS }, () => new Map());
  for (const x of p.responses) {
    const hs = harness(x.harness);
    hs.responses[x.wk]!++;
    hs.tokens[x.wk]! += x.total;
    hs.total += x.total;
    if (!x.model) continue;
    let s = m.get(x.model);
    if (!s) m.set(x.model, (s = { responses: zeros(W), tokens: zeros(W), total: 0, count: 0, first: Infinity, last: 0, months: new Set() }));
    s.responses[x.wk]!++;
    s.tokens[x.wk]! += x.total;
    s.total += x.total;
    s.count++;
    s.first = Math.min(s.first, x.ts);
    s.last = Math.max(s.last, x.ts);
    monthModels[x.mo]!.add(x.model);
    bump(monthModelTokens[x.mo]!, x.model, x.total);
    const vendor = modelInfo(x.model).vendor;
    (vendorMonth.get(vendor) ?? vendorMonth.set(vendor, zeros(MONTHS)).get(vendor)!)[x.mo]! += x.total;
    monthTotal[x.mo]! += x.total;
  }
  for (const x of p.prompts) harness(x.harness).prompts[x.wk]!++;

  const ranked = [...m.entries()].sort((a, b) => b[1].total - a[1].total);
  const topOfWeek = (pick: "responses" | "tokens") =>
    Array.from({ length: W }, (_, w) => {
      let best: string | null = null;
      let bestN = 0;
      for (const [id, s] of ranked) {
        if (s[pick][w]! > bestN) {
          bestN = s[pick][w]!;
          best = id;
        }
      }
      return best;
    });
  // a reign: the weeks from the first to the last week in which one model was on top, with no
  // other model on top between them. a week with no data does not end a reign.
  const reigns = (tops: (string | null)[]) => {
    const out: { model: string; vendor: string; from: string; to: string; weeks: number; activeWeeks: number; fromWeek: number; toWeek: number }[] = [];
    let cur: { id: string; from: number; to: number; active: number } | null = null;
    const flush = () => {
      if (cur) out.push({ model: label(cur.id), vendor: modelInfo(cur.id).vendor, from: weekStarts[cur.from]!, to: weekEnd(cur.to), weeks: cur.to - cur.from + 1, activeWeeks: cur.active, fromWeek: cur.from, toWeek: cur.to });
    };
    for (let w = 0; w < W; w++) {
      const id = tops[w];
      if (!id) continue;
      if (cur && cur.id === id) {
        cur.to = w;
        cur.active++;
      } else {
        flush();
        cur = { id, from: w, to: w, active: 1 };
      }
    }
    flush();
    return out;
  };
  const byResponses = topOfWeek("responses");
  const byTokens = topOfWeek("tokens");
  const vendors = [...vendorMonth.entries()].sort((a, b) => sum(b[1]) - sum(a[1]));
  return {
    weekStarts,
    lastWeek,
    models: ranked.slice(0, 8).map(([id, s]) => ({ id, label: label(id), vendor: modelInfo(id).vendor, responses: s.responses, tokens: s.tokens })),
    harnesses: [...h.entries()].sort((a, b) => b[1].total - a[1].total || sum(b[1].prompts) - sum(a[1].prompts)).map(([id, s]) => ({ id, name: harnessName(id), prompts: s.prompts, responses: s.responses, tokens: s.tokens })),
    topByTokens: byTokens.map((id) => (id ? label(id) : null)),
    topByResponses: byResponses.map((id) => (id ? label(id) : null)),
    reigns: reigns(byTokens),
    reignsByResponses: reigns(byResponses),
    modelSpans: ranked.map(([id, s]) => ({
      id,
      label: label(id),
      vendor: modelInfo(id).vendor,
      firstSeen: dayKey(s.first),
      lastSeen: dayKey(s.last),
      activeWeeks: s.responses.filter((n) => n > 0).length,
      responses: s.count,
      tokens: s.total,
    })),
    modelsPerMonth: monthModels.map((s) => s.size),
    // models with 1 percent or more of the month's tokens: leaves out one-off tries and unnamed models
    mainModelsPerMonth: monthModelTokens.map((m, i) => [...m.values()].filter((n) => n > 0 && n >= monthTotal[i]! * 0.01).length),
    vendorShare: vendors.map(([vendor, values]) => ({ vendor, tokens: values, share: values.map((v, i) => ratio(v, monthTotal[i]!)) })),
  };
}

// --- projects ----------------------------------------------------------------------------
function projects(p: Prepared) {
  interface P {
    prompts: number;
    sessions: Set<string>;
    tokens: number;
    toolCalls: number;
    days: Set<number>;
    first: number;
    last: number;
    models: Map<string, number>;
    harnesses: Map<string, number>;
    weeks: number[];
  }
  const map = new Map<string, P>();
  const get = (name: string) => map.get(name) ?? map.set(name, { prompts: 0, sessions: new Set(), tokens: 0, toolCalls: 0, days: new Set(), first: Infinity, last: 0, models: new Map(), harnesses: new Map(), weeks: zeros(p.weekCount) }).get(name)!;
  for (const x of p.prompts) {
    if (!isProject(x.project)) continue;
    const s = get(x.project);
    s.prompts++;
    s.sessions.add(x.key);
    s.days.add(x.di);
    s.first = Math.min(s.first, x.ts);
    s.last = Math.max(s.last, x.ts);
    bump(s.harnesses, x.harness);
    s.weeks[x.wk]!++;
  }
  for (const x of p.responses) {
    if (!isProject(x.project)) continue;
    const s = get(x.project);
    s.tokens += x.total;
    if (x.model) bump(s.models, x.model, x.total);
  }
  for (const x of p.tools) if (isProject(x.project)) get(x.project).toolCalls++;
  const totalPrompts = p.prompts.length;
  const withPrompt = [...map.entries()].filter(([, s]) => s.prompts > 0);
  const list = withPrompt
    .sort((a, b) => b[1].prompts - a[1].prompts)
    .slice(0, 12)
    .map(([name, s]) => {
      const model = topKey(s.models);
      const harness = topKey(s.harnesses);
      return {
        name,
        prompts: s.prompts,
        share: ratio(s.prompts, totalPrompts),
        sessions: s.sessions.size,
        tokens: s.tokens,
        toolCalls: s.toolCalls,
        activeDays: s.days.size,
        firstDay: dayKey(s.first),
        lastDay: dayKey(s.last),
        topModel: model ? label(model) : null,
        topHarness: harness ? harnessName(harness) : null,
        weeklyPrompts: s.weeks,
      };
    });
  return { list, projectCount: withPrompt.length, promptsWithProject: p.prompts.filter((x) => isProject(x.project)).length };
}

// --- live sessions: the sweep that parallel, rhythm and leverage share -----------------------
interface Sweep {
  peak: number;
  peakAt: number;
  agentMs: number;
  wallMs: number;
  /** ms of the year with at least N conversations live */
  atLeast: Map<number, number>;
  dayMax: number[];
  monthMax: number[];
}
const LEVELS = [2, 5, 10, 20];
function sweep(p: Prepared): Sweep {
  const edges: [number, number][] = [];
  let agentMs = 0;
  for (const list of p.spans.values()) {
    for (const [a, b] of list) {
      agentMs += b - a;
      edges.push([a, 1], [b, -1]);
    }
  }
  edges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const atLeast = new Map(LEVELS.map((n) => [n, 0]));
  const dayMax = zeros(p.daysInYear);
  const monthMax = zeros(MONTHS);
  const dayOf = (ts: number) => {
    const d = new Date(ts);
    return Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() - p.yearStart) / DAY_MS);
  };
  const mark = (ts: number, n: number) => {
    const di = dayOf(ts);
    if (di >= 0 && di < p.daysInYear) {
      dayMax[di] = Math.max(dayMax[di]!, n);
      const mo = new Date(ts).getMonth();
      monthMax[mo] = Math.max(monthMax[mo]!, n);
    }
  };
  let live = 0;
  let lastT = 0;
  let wallMs = 0;
  let peak = 0;
  let peakAt = 0;
  for (const [t, delta] of edges) {
    if (live > 0) {
      wallMs += t - lastT;
      for (const n of LEVELS) if (live >= n) atLeast.set(n, atLeast.get(n)! + (t - lastT));
      // a span that crosses midnight is live on the next day too
      for (let day = lastT + DAY_MS; dayOf(day) <= dayOf(t); day += DAY_MS) mark(Math.min(day, t), live);
      mark(t, live);
    }
    live += delta;
    lastT = t;
    mark(t, live);
    if (live > peak) {
      peak = live;
      peakAt = t;
    }
  }
  return { peak, peakAt, agentMs, wallMs, atLeast, dayMax, monthMax };
}

// --- rhythm ------------------------------------------------------------------------------
function rhythm(p: Prepared, sw: Sweep) {
  const D = p.daysInYear;
  const hour = { prompts: zeros(24), responses: zeros(24), tokens: zeros(24), fresh: zeros(24), toolCalls: zeros(24) };
  const grid = () => Array.from({ length: 7 }, () => zeros(24));
  const weekHour = { prompts: grid(), tokens: grid() };
  const day = { prompts: zeros(D), tokens: zeros(D), fresh: zeros(D), toolCalls: zeros(D) };
  const daySessions: Set<string>[] = Array.from({ length: D }, () => new Set());
  const dayAgents: Set<string>[] = Array.from({ length: D }, () => new Set());
  const dayProjectPrompts: Map<string, number>[] = Array.from({ length: D }, () => new Map());
  const dayProjectTokens: Map<string, number>[] = Array.from({ length: D }, () => new Map());
  const dayModel: Map<string, number>[] = Array.from({ length: D }, () => new Map());
  const dayModelResponses: Map<string, number>[] = Array.from({ length: D }, () => new Map());
  // the first and the last prompt of a day that runs from 05:00 to 05:00
  const first = new Map<number, number>();
  const last = new Map<number, number>();
  for (const x of p.prompts) {
    hour.prompts[x.hr]!++;
    weekHour.prompts[x.wd]![x.hr]!++;
    day.prompts[x.di]!++;
    daySessions[x.di]!.add(x.key);
    if (isProject(x.project)) bump(dayProjectPrompts[x.di]!, x.project);
    const shifted = x.ts - DAY_START_HOUR * 3_600_000;
    const d = new Date(shifted);
    const start = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    // minutes after the midnight that opens the day: 05:00 = 300, 01:30 the next morning = 1530
    const minutes = Math.round((x.ts - start) / 60_000);
    first.set(start, Math.min(first.get(start) ?? Infinity, minutes));
    last.set(start, Math.max(last.get(start) ?? -Infinity, minutes));
  }
  for (const x of p.responses) {
    hour.responses[x.hr]!++;
    hour.tokens[x.hr]! += x.total;
    hour.fresh[x.hr]! += x.fresh;
    weekHour.tokens[x.wd]![x.hr]! += x.total;
    day.tokens[x.di]! += x.total;
    day.fresh[x.di]! += x.fresh;
    dayAgents[x.di]!.add(x.key);
    if (isProject(x.project)) bump(dayProjectTokens[x.di]!, x.project, x.total);
    if (x.model) {
      bump(dayModel[x.di]!, x.model, x.total);
      bump(dayModelResponses[x.di]!, x.model);
    }
  }
  for (const x of p.tools) {
    hour.toolCalls[x.hr]!++;
    day.toolCalls[x.di]!++;
    dayAgents[x.di]!.add(x.key);
  }
  const topProject = dayProjectPrompts.map((m, i) => topKey(m) ?? topKey(dayProjectTokens[i]!));
  // by tokens. a day whose responses have no token counts falls back to the count of responses
  const topModel = dayModel.map((m, i) => {
    const best = top(m, 1)[0];
    const id = best && best.n > 0 ? best.name : topKey(dayModelResponses[i]!);
    return id ? label(id) : null;
  });
  const sessions = daySessions.map((s) => s.size);
  const row = (i: number) => ({ date: p.dayDate(i), prompts: day.prompts[i]!, tokens: day.tokens[i]!, fresh: day.fresh[i]!, sessions: sessions[i]!, maxLive: sw.dayMax[i]!, topProject: topProject[i]!, topModel: topModel[i]! });
  const order = (pick: number[]) =>
    pick
      .map((n, i) => [n, i] as const)
      .filter(([n]) => n > 0)
      .sort((a, b) => b[0] - a[0])
      .slice(0, 10)
      .map(([, i]) => row(i));

  // streaks and breaks over days with one prompt or more
  const active = day.prompts.map((n) => n > 0);
  const firstActive = active.indexOf(true);
  const lastActive = active.lastIndexOf(true);
  const span = (from: number, to: number) => ({ days: to - from + 1, from: p.dayDate(from), to: p.dayDate(to) });
  let longestStreak: ReturnType<typeof span> | null = null;
  let longestBreak: ReturnType<typeof span> | null = null;
  let currentStreak: ReturnType<typeof span> | null = null;
  if (firstActive >= 0) {
    let start = firstActive;
    for (let i = firstActive + 1; i <= lastActive + 1; i++) {
      if (i <= lastActive && active[i] === active[start]) continue;
      const run = span(start, i - 1);
      if (active[start]) {
        if (!longestStreak || run.days > longestStreak.days) longestStreak = run;
        if (i - 1 === lastActive) currentStreak = run;
      } else if (!longestBreak || run.days > longestBreak.days) longestBreak = run;
      start = i;
    }
  }
  const timeOf = (list: number[]) => {
    list.sort((a, b) => a - b);
    const minutes = median(list);
    return { time: `${pad(Math.floor(minutes / 60) % 24)}:${pad(minutes % 60)}`, minutes, days: list.length };
  };
  const maxAt = (list: number[]) => list.indexOf(Math.max(...list));
  return {
    byHour: hour,
    peakHours: { prompts: maxAt(hour.prompts), responses: maxAt(hour.responses), tokens: maxAt(hour.tokens), fresh: maxAt(hour.fresh), toolCalls: maxAt(hour.toolCalls) },
    byWeekdayHour: weekHour,
    byDay: {
      prompts: day.prompts,
      tokens: day.tokens,
      fresh: day.fresh,
      toolCalls: day.toolCalls,
      sessions,
      agentSessions: dayAgents.map((s) => s.size),
      maxLive: sw.dayMax,
      topProject,
      topModel,
    },
    biggestDaysByTokens: order(day.tokens),
    biggestDaysByPrompts: order(day.prompts),
    firstPrompt: timeOf([...first.values()]),
    lastPrompt: timeOf([...last.values()]),
    activeDays: active.filter(Boolean).length,
    longestStreak,
    currentStreak,
    longestBreak,
  };
}

// --- parallel ------------------------------------------------------------------------------
function parallel(p: Prepared, sw: Sweep) {
  const half = (PEAK_WINDOW_MIN / 2) * 60_000;
  const from = sw.peakAt - half;
  const to = sw.peakAt + half;
  const bars: { row: number; start: number; end: number; harness: string; model: string; project: string | null; isSubagent: boolean }[] = [];
  if (sw.peak) {
    const hits: { c: string; first: number; list: [number, number][] }[] = [];
    for (const [c, list] of p.spans) {
      const inside = list.filter(([a, b]) => b > from && a < to);
      if (inside.length) hits.push({ c, first: inside[0]![0], list: inside });
    }
    hits.sort((a, b) => a.first - b.first);
    hits.forEach((hit, row) => {
      const info = p.conv(hit.c);
      for (const [a, b] of hit.list) {
        bars.push({ row, start: round((Math.max(a, from) - from) / 60_000), end: round((Math.min(b, to) - from) / 60_000), harness: harnessName(info.harness), model: info.model, project: isProject(info.project) ? info.project : null, isSubagent: info.isSubagent });
      }
    });
  }
  const liveAtPeak = new Set(bars.filter((b) => b.start <= PEAK_WINDOW_MIN / 2 && b.end > PEAK_WINDOW_MIN / 2).map((b) => b.row));
  const peakBars = bars.filter((b) => liveAtPeak.has(b.row));
  const count = (pick: (b: (typeof bars)[number]) => string) => {
    const seen = new Map<number, string>();
    for (const b of peakBars) seen.set(b.row, pick(b));
    const m = new Map<string, number>();
    for (const v of seen.values()) bump(m, v);
    return top(m, 12);
  };
  return {
    peak: sw.peak
      ? {
          count: sw.peak,
          ts: sw.peakAt,
          date: dayKey(sw.peakAt),
          time: clock(sw.peakAt),
          byHarness: count((b) => b.harness),
          byModel: count((b) => b.model || "unknown"),
          byProject: count((b) => b.project ?? "unknown"),
          subagents: new Set(peakBars.filter((b) => b.isSubagent).map((b) => b.row)).size,
        }
      : null,
    window: { from, to, fromTime: clock(from), toTime: clock(to), minutes: PEAK_WINDOW_MIN, sessionCount: new Set(bars.map((b) => b.row)).size, sessions: bars },
    hoursWithAtLeast: Object.fromEntries(LEVELS.map((n) => [n, round(sw.atLeast.get(n)! / 3_600_000)])) as Record<string, number>,
    maxByMonth: sw.monthMax,
    wallHours: round(sw.wallMs / 3_600_000),
    agentHours: round(sw.agentMs / 3_600_000),
  };
}

// --- delegation ------------------------------------------------------------------------------
function delegation(p: Prepared, tok: ReturnType<typeof tokens>) {
  const types = new Map<string, number>();
  const pairs = new Map<string, number>();
  const byMonth = zeros(MONTHS);
  const byHarness = new Map<string, number>();
  const direct = new Map<string, StartEv[]>();
  let native = 0;
  let orchestrated = 0;
  let crossVendor = 0;
  for (const s of p.starts) {
    if (s.native) native++;
    else orchestrated++;
    if (s.type) bump(types, s.type);
    byMonth[s.mo]!++;
    bump(byHarness, s.harness);
    (direct.get(s.parent) ?? direct.set(s.parent, []).get(s.parent)!).push(s);
    const a = s.parentModel ? modelInfo(s.parentModel) : null;
    const b = s.childModel ? modelInfo(s.childModel) : a;
    if (a && b) {
      bump(pairs, `${a.id}\u0000${b.id}`);
      if (a.vendor !== b.vendor) crossVendor++;
    }
  }
  // every agent below a conversation, with the agents that its agents started
  const totalCache = new Map<string, number>();
  const total = (c: string, path: Set<string>): number => {
    const hit = totalCache.get(c);
    if (hit !== undefined) return hit;
    if (path.has(c)) return 0;
    path.add(c);
    let n = 0;
    const kids = new Set<string>();
    for (const s of direct.get(c) ?? []) {
      n++;
      if (s.child && !kids.has(s.child)) {
        kids.add(s.child);
        n += total(s.child, path);
      }
    }
    path.delete(c);
    totalCache.set(c, n);
    return n;
  };
  const fanOuts = [...direct.entries()]
    // a conversation that an agent started is a part of its parent's fan-out, not a fan-out of its own
    .filter(([c]) => !p.parentOf.has(c))
    .map(([c, list]) => {
      const info = p.conv(c);
      const firstTs = list.reduce((a, s) => Math.min(a, s.ts), Infinity);
      const lastTs = list.reduce((a, s) => Math.max(a, s.ts), 0);
      return { direct: list.length, total: total(c, new Set()), date: dayKey(firstTs), lastDate: dayKey(lastTs), harness: harnessName(info.harness), model: info.model, project: isProject(info.project) ? info.project : null };
    })
    .sort((a, b) => b.total - a.total || b.direct - a.direct)
    .slice(0, 10);
  // depth: 1 = an agent that a human's conversation started
  let maxDepth = 0;
  for (const c of p.parentOf.keys()) {
    let depth = 0;
    const path = new Set<string>();
    for (let cur: string | undefined = c; cur && p.parentOf.has(cur) && !path.has(cur); cur = p.parentOf.get(cur)) {
      path.add(cur);
      depth++;
    }
    maxDepth = Math.max(maxDepth, depth);
  }
  const allResponses = p.responses.length;
  return {
    spawns: native + orchestrated,
    native,
    orchestrated,
    crossVendor,
    byType: top(types, 12),
    typed: sum([...types.values()]),
    byHarness: top(byHarness, 8).map((x) => ({ name: harnessName(x.name), n: x.n })),
    pairs: [...pairs.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 20)
      .map(([k, n]) => {
        const [a, b] = k.split("\u0000") as [string, string];
        const fa = modelInfo(a);
        const fb = modelInfo(b);
        return { from: fa.label, to: fb.label, fromVendor: fa.vendor, toVendor: fb.vendor, n };
      }),
    fanOuts,
    maxDepth,
    subagentResponseShare: ratio(tok.subagent.responses, allResponses),
    subagentTokenShare: ratio(tok.subagent.total, tok.total),
    subagentFreshShare: ratio(tok.subagent.fresh, tok.fresh),
    byMonth,
  };
}

// --- turns ------------------------------------------------------------------------------------
// a turn starts at a human prompt. it holds the agent events (responses, tool calls, starts of
// agents) of that conversation, and of the agents below it that have no human prompt of their
// own, up to the next human prompt of the conversation. the run of a turn ends at the first
// silent gap longer than TURN_GAP_MS: that is a sleeping laptop, a wait for the human, or work
// that another agent started again later.
interface TurnEvent {
  ts: number;
  tokens: number;
  /** 0 = response, 1 = tool call, 2 = start of an agent */
  kind: 0 | 1 | 2;
  model: string | null;
  harness: string | null;
  own: boolean;
}
interface Turn {
  conv: string;
  ts: number;
  wc: number;
  /** the run starts at an answer that the human clicked, not at a prompt */
  click: boolean;
  events: TurnEvent[];
  /** minutes of the unbroken run after the prompt */
  minutes: number;
  /** minutes of activity after the first pause, before the next prompt */
  later: number;
  /** minutes from the prompt to the last activity before the next prompt, pauses included */
  wall: number;
  pauses: number;
  tokens: number;
  toolCalls: number;
  starts: number;
  model: string | null;
  harness: string | null;
}
function turns(p: Prepared): Turn[] {
  const byConv = new Map<string, Turn[]>();
  const start = (x: PromptEv, click: boolean) => {
    const t: Turn = { conv: x.conv, ts: x.ts, wc: x.dg.wc, click, events: [], minutes: 0, later: 0, wall: 0, pauses: 0, tokens: 0, toolCalls: 0, starts: 0, model: null, harness: null };
    (byConv.get(x.conv) ?? byConv.set(x.conv, []).get(x.conv)!).push(t);
  };
  for (const x of p.prompts) start(x, false);
  for (const x of p.clicks) start(x, true);
  for (const list of byConv.values()) list.sort((a, b) => a.ts - b.ts);
  // the conversation whose turns get an event: the event's own conversation when it has a human
  // prompt, else the nearest conversation above it that has one
  const ownerCache = new Map<string, Turn[] | null>();
  const owner = (c: string): Turn[] | null => {
    const hit = ownerCache.get(c);
    if (hit !== undefined) return hit;
    let found: Turn[] | null = null;
    const path = new Set<string>();
    for (let cur: string | undefined = c; cur && !path.has(cur) && path.size < 10; cur = p.parentOf.get(cur)) {
      path.add(cur);
      const list = byConv.get(cur);
      if (list) {
        found = list;
        break;
      }
    }
    ownerCache.set(c, found);
    return found;
  };
  const add = (c: string, ts: number, tokens: number, kind: 0 | 1 | 2, model: string | null, harness: string | null) => {
    const list = owner(c);
    if (!list) return;
    // the last prompt at or before the event
    let lo = 0;
    let hi = list.length - 1;
    let at = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid]!.ts <= ts) {
        at = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    if (at >= 0) list[at]!.events.push({ ts, tokens, kind, model, harness, own: list[at]!.conv === c });
  };
  for (const x of p.responses) add(x.conv, x.ts, x.total, 0, x.model, x.harness);
  for (const x of p.tools) add(x.conv, x.ts, 0, 1, null, null);
  for (const s of p.starts) add(s.parent, s.ts, 0, 2, null, null);

  const out: Turn[] = [];
  for (const list of byConv.values()) {
    for (const t of list) {
      if (!t.events.length) continue;
      t.events.sort((a, b) => a.ts - b.ts);
      const own = new Map<string, number>();
      const any = new Map<string, number>();
      const harness = new Map<string, number>();
      let prev = t.ts;
      let run = 0;
      let later = 0;
      for (const e of t.events) {
        const gap = e.ts - prev;
        prev = e.ts;
        if (gap > TURN_GAP_MS) {
          t.pauses++;
          continue;
        }
        if (t.pauses) {
          later += gap;
          continue;
        }
        run += gap;
        t.tokens += e.tokens;
        if (e.kind === 1) t.toolCalls++;
        else if (e.kind === 2) t.starts++;
        else {
          if (e.model) bump(e.own ? own : any, e.model, e.tokens || 1);
          if (e.own && e.harness) bump(harness, e.harness);
        }
      }
      t.minutes = run / 60_000;
      t.later = later / 60_000;
      t.wall = (prev - t.ts) / 60_000;
      // the model that the human talked to. when the conversation has no response of its own in the run, the model of its agents
      t.model = topKey(own) ?? topKey(any);
      t.harness = topKey(harness);
      t.events = [];
      out.push(t);
    }
  }
  return out;
}

function tasks(p: Prepared, list: Turn[]) {
  const sorted = [...list].sort((a, b) => b.minutes - a.minutes);
  const minutes = list.map((t) => t.minutes).sort((a, b) => a - b);
  const over = (n: number) => list.filter((t) => t.minutes > n).length;
  const longest = sorted.slice(0, 12).map((t) => {
    const info = p.conv(t.conv);
    return {
      minutes: round(t.minutes),
      date: dayKey(t.ts),
      start: clock(t.ts),
      end: clock(t.ts + t.minutes * 60_000),
      harness: harnessName(t.harness ?? info.harness),
      model: t.model ? label(t.model) : info.model,
      project: isProject(info.project) ? info.project : null,
      toolCalls: t.toolCalls,
      tokens: t.tokens,
      subagents: t.starts,
      promptWords: t.wc,
      click: t.click,
      laterMinutes: round(t.later),
      wallMinutes: round(t.wall),
      pauses: t.pauses,
    };
  });

  // the longest sittings: stretches of one conversation with no silent gap over the turn gap.
  // prompts, responses and tool calls of the conversation itself are its events.
  const times = new Map<string, number[]>();
  const note = (c: string, ts: number) => (times.get(c) ?? times.set(c, []).get(c)!).push(ts);
  for (const x of p.prompts) note(x.conv, x.ts);
  // a conversation with no human prompt is an agent's own session: it is not a sitting
  for (const x of p.responses) if (times.has(x.conv)) note(x.conv, x.ts);
  for (const x of p.tools) if (times.has(x.conv)) note(x.conv, x.ts);
  const stretches: { c: string; a: number; b: number }[] = [];
  for (const [c, ts] of times) {
    ts.sort((x, y) => x - y);
    let a = ts[0]!;
    let prev = a;
    for (let i = 1; i <= ts.length; i++) {
      const t = ts[i];
      if (t !== undefined && t - prev <= TURN_GAP_MS) {
        prev = t;
        continue;
      }
      stretches.push({ c, a, b: prev });
      if (t !== undefined) a = prev = t;
    }
  }
  stretches.sort((x, y) => y.b - y.a - (x.b - x.a));
  const longestSessions = stretches.slice(0, 10).map(({ c, a, b }) => {
    const info = p.conv(c);
    const inside = <T extends { conv: string; ts: number }>(rows: T[]) => rows.filter((x) => x.conv === c && x.ts >= a && x.ts <= b);
    const harness = new Map<string, number>();
    const model = new Map<string, number>();
    for (const x of inside(p.responses)) {
      bump(harness, x.harness);
      if (x.model) bump(model, x.model);
    }
    const topModel = topKey(model);
    return {
      hours: round((b - a) / 3_600_000, 2),
      date: dayKey(a),
      start: clock(a),
      end: clock(b),
      harness: harnessName(topKey(harness) ?? info.harness),
      model: topModel ? label(topModel) : info.model,
      project: isProject(info.project) ? info.project : null,
      isSubagent: info.isSubagent,
      prompts: inside(p.prompts).length,
      tokens: sum(inside(p.responses).map((x) => x.total)),
      toolCalls: inside(p.tools).length,
    };
  });
  return {
    gapMinutes: TURN_GAP_MS / 60_000,
    turns: list.length,
    promptsWithNoActivity: p.prompts.length - list.filter((t) => !t.click).length,
    medianMinutes: round(median(minutes), 2),
    meanMinutes: round(list.length ? sum(minutes) / list.length : 0, 2),
    p90Minutes: round(minutes[Math.floor(minutes.length * 0.9)] ?? 0, 2),
    over10: over(10),
    over30: over(30),
    over60: over(60),
    over180: over(180),
    totalHours: round(sum(minutes) / 60),
    laterHours: round(sum(list.map((t) => t.later)) / 60),
    resumedTurns: list.filter((t) => t.later > 0).length,
    longest,
    longestSessions,
  };
}

// --- tools ------------------------------------------------------------------------------------
function toolStats(p: Prepared) {
  const byKind = new Map<string, number>();
  const names = new Map<string, number>();
  const shell = new Map<string, number>();
  const mcp = new Map<string, number>();
  const skills = new Map<string, number>();
  const webNames = new Map<string, number>();
  const monthTotal = zeros(MONTHS);
  const monthErrors = zeros(MONTHS);
  const monthNames: Map<string, number>[] = Array.from({ length: MONTHS }, () => new Map());
  const monthKinds: Map<string, number>[] = Array.from({ length: MONTHS }, () => new Map());
  const kindMonth = new Map<string, number[]>();
  const errorsByKind = new Map<string, number>();
  const web = { total: 0, search: 0, fetch: 0, other: 0 };
  let errors = 0;
  let shellTotal = 0;
  for (const t of p.tools) {
    bump(byKind, t.kind);
    monthTotal[t.mo]!++;
    bump(monthKinds[t.mo]!, t.kind);
    (kindMonth.get(t.kind) ?? kindMonth.set(t.kind, zeros(MONTHS)).get(t.kind)!)[t.mo]!++;
    if (t.error) {
      errors++;
      monthErrors[t.mo]!++;
      bump(errorsByKind, t.kind);
    }
    if (t.kind === "shell") {
      shellTotal++;
      for (const part of t.programs) bump(shell, part);
    } else if (t.kind === "mcp") {
      if (t.mcpServer) bump(mcp, t.mcpServer);
    } else if (t.kind === "skill") {
      if (t.skill) bump(skills, t.skill);
    } else if (t.kind === "web") {
      web.total++;
      bump(webNames, t.name);
      if (/search/i.test(t.name)) web.search++;
      else if (/fetch|url|open|browse|read/i.test(t.name)) web.fetch++;
      else web.other++;
    }
    // the aggregator's rule for tool names: shell and mcp calls have their own lists
    if (t.kind !== "mcp" && t.kind !== "shell") {
      bump(names, t.name);
      bump(monthNames[t.mo]!, t.name);
    }
  }
  const total = p.tools.length;
  const reads = byKind.get("read") ?? 0;
  const edits = byKind.get("edit") ?? 0;
  const kinds = top(byKind, 12);
  return {
    total,
    perPrompt: ratio(total, p.prompts.length, 1),
    byKind: kinds,
    top: top(names, 20),
    shell: top(shell, 20),
    shellTotal,
    mcp: top(mcp, 20),
    mcpServers: mcp.size,
    skills: top(skills, 20),
    skillCount: skills.size,
    errors,
    errorRate: ratio(errors, total),
    errorsByKind: kinds.map((k) => ({ name: k.name, n: errorsByKind.get(k.name) ?? 0, rate: ratio(errorsByKind.get(k.name) ?? 0, k.n) })),
    byMonth: {
      total: monthTotal,
      errors: monthErrors,
      errorRate: monthErrors.map((n, i) => ratio(n, monthTotal[i]!)),
      topKind: monthKinds.map((m) => topKey(m)),
      topTool: monthNames.map((m) => top(m, 1)[0] ?? null),
      kinds: kinds.map((k) => ({ kind: k.name, values: kindMonth.get(k.name)! })),
    },
    web: { ...web, names: top(webNames, 8) },
    reads,
    edits,
    readsPerEdit: ratio(reads, edits, 2),
  };
}

// --- code ------------------------------------------------------------------------------------
function code(p: Prepared) {
  const month = { commits: zeros(MONTHS), pushes: zeros(MONTHS), prs: zeros(MONTHS), edits: zeros(MONTHS), linesAdded: zeros(MONTHS), linesRemoved: zeros(MONTHS), filesEdited: zeros(MONTHS) };
  const files = new Set<string>();
  const monthFiles: Set<string>[] = Array.from({ length: MONTHS }, () => new Set());
  const commitsByProject = new Map<string, number>();
  let commits = 0;
  let pushes = 0;
  let edits = 0;
  let linesAdded = 0;
  let linesRemoved = 0;
  for (const t of p.tools) {
    if (t.commit) {
      commits++;
      month.commits[t.mo]!++;
      if (isProject(t.project)) bump(commitsByProject, t.project);
    }
    if (t.push) {
      pushes++;
      month.pushes[t.mo]!++;
    }
    if (t.kind !== "edit") continue;
    edits++;
    month.edits[t.mo]!++;
    linesAdded += t.linesAdded;
    linesRemoved += t.linesRemoved;
    month.linesAdded[t.mo]! += t.linesAdded;
    month.linesRemoved[t.mo]! += t.linesRemoved;
    if (t.filePath) {
      files.add(t.filePath);
      monthFiles[t.mo]!.add(t.filePath);
    }
  }
  month.filesEdited = monthFiles.map((s) => s.size);
  const prProjects = new Map<string, number>();
  for (const pr of p.prs) {
    if (pr.inYear) month.prs[pr.mo]!++;
    // the project of the session that opened it. when that is not known, the repository name in the link
    const name = isProject(pr.project) ? pr.project : (pr.url.match(/github\.com\/[^/]+\/([^/]+)\/pull\//)?.[1] ?? null);
    if (name) bump(prProjects, name);
  }
  return {
    commits,
    pushes,
    prs: p.prs.length,
    edits,
    linesAdded,
    linesRemoved,
    filesEdited: files.size,
    byMonth: month,
    prsByProject: top(prProjects, 8),
    commitsByProject: top(commitsByProject, 8),
  };
}

// --- voice ------------------------------------------------------------------------------------
function voice(p: Prepared) {
  const words = new Map<string, number>();
  const favorites = new Map<string, number>();
  const openers = new Map<string, number>();
  const monthWords: Map<string, number>[] = Array.from({ length: MONTHS }, () => new Map());
  const monthWordPrompts: Map<string, number>[] = Array.from({ length: MONTHS }, () => new Map());
  const month = { prompts: zeros(MONTHS), typed: zeros(MONTHS), words: zeros(MONTHS), please: zeros(MONTHS), thanks: zeros(MONTHS), swears: zeros(MONTHS), questions: zeros(MONTHS), short: zeros(MONTHS) };
  const monthLengths: number[][] = Array.from({ length: MONTHS }, () => []);
  const hourWords = zeros(24);
  const hourTyped = zeros(24);
  const lengths: number[] = [];
  let please = 0;
  let thanks = 0;
  let swears = 0;
  let questions = 0;
  let short = 0;
  let wordsTyped = 0;
  let pasted = 0;
  let opened = 0;
  for (const x of p.prompts) {
    month.prompts[x.mo]!++;
    const dg = x.dg;
    // a prompt this long is a paste or an agent's brief: it stays out of the word statistics
    if (dg.wc > MAX_TYPED_WORDS) {
      pasted++;
      continue;
    }
    lengths.push(dg.wc);
    monthLengths[x.mo]!.push(dg.wc);
    month.typed[x.mo]!++;
    month.words[x.mo]! += dg.wc;
    wordsTyped += dg.wc;
    hourWords[x.hr]! += dg.wc;
    hourTyped[x.hr]!++;
    if (dg.wc <= 5) {
      short++;
      month.short[x.mo]!++;
    }
    if (dg.please) {
      please++;
      month.please[x.mo]!++;
    }
    if (dg.thanks) {
      thanks++;
      month.thanks[x.mo]!++;
    }
    if (dg.question) {
      questions++;
      month.questions[x.mo]!++;
    }
    swears += dg.swears;
    month.swears[x.mo]! += dg.swears;
    let prev = "";
    for (const w of dg.words) {
      bump(words, w);
      bump(monthWords[x.mo]!, w);
      // the words are sorted, so a repeat is next to its first use
      if (w !== prev) bump(monthWordPrompts[x.mo]!, w);
      prev = w;
    }
    if (dg.favorite) bump(favorites, dg.favorite);
    if (x.opener) {
      opened++;
      bump(openers, x.opener);
    }
  }
  lengths.sort((a, b) => a - b);

  // the word of each month: much more frequent in that month than in the other months.
  // rank by the z-score of the log-odds ratio, which favors words that are both frequent and special.
  const allWords = sum([...words.values()]);
  const distinctive = monthWords.map((m, mo) => {
    const tm = sum([...m.values()]);
    const tr = allWords - tm;
    if (month.typed[mo]! < 50 || tr <= 0) return null;
    const scored: { word: string; n: number; rest: number; lift: number; z: number }[] = [];
    for (const [word, n] of m) {
      if (n < 8 || (monthWordPrompts[mo]!.get(word) ?? 0) < 6) continue;
      const rest = (words.get(word) ?? 0) - n;
      const a = 0.5;
      const delta = Math.log((n + a) / (tm - n + a)) - Math.log((rest + a) / (tr - rest + a));
      const z = delta / Math.sqrt(1 / (n + a) + 1 / (rest + a));
      scored.push({ word, n, rest, lift: round(((n + a) / tm) / ((rest + a) / tr), 1), z: round(z, 2) });
    }
    scored.sort((x, y) => y.z - x.z);
    const best = scored[0];
    return best ? { month: mo + 1, word: best.word, n: best.n, rest: best.rest, lift: best.lift, z: best.z, runnersUp: scored.slice(1, 5).map((s) => ({ word: s.word, n: s.n, rest: s.rest, lift: s.lift })) } : null;
  });

  // the most used words of each month, without the words of every month (a name, the main project):
  // a word that is in the top 20 of half the active months or more says nothing about one month.
  const activeMonths = monthWords.map((_, mo) => mo).filter((mo) => month.typed[mo]! >= 50);
  const top20 = new Map<string, number>();
  for (const mo of activeMonths) {
    const ranked = [...monthWords[mo]!].filter(([w]) => (monthWordPrompts[mo]!.get(w) ?? 0) >= 6).sort((a, b) => b[1] - a[1]).slice(0, 20);
    for (const [w] of ranked) top20.set(w, (top20.get(w) ?? 0) + 1);
  }
  const constant = new Set([...top20].filter(([, k]) => k >= Math.max(2, activeMonths.length / 2)).map(([w]) => w));
  const monthTop = monthWords.map((m, mo) => {
    if (month.typed[mo]! < 50) return null;
    const list = [...m]
      .filter(([w]) => !constant.has(w) && (monthWordPrompts[mo]!.get(w) ?? 0) >= 6)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([word, n]) => ({ word, n, prompts: monthWordPrompts[mo]!.get(word) ?? 0 }));
    return { month: mo + 1, words: list };
  });

  const hourAvg = hourWords.map((w, h) => (hourTyped[h]! ? round(w / hourTyped[h]!, 1) : 0));
  let longHour = -1;
  for (let h = 0; h < 24; h++) if (hourTyped[h]! >= 30 && (longHour < 0 || hourAvg[h]! > hourAvg[longHour]!)) longHour = h;
  let shortHour = -1;
  for (let h = 0; h < 24; h++) if (hourTyped[h]! >= 30 && (shortHour < 0 || hourAvg[h]! < hourAvg[shortHour]!)) shortHour = h;
  const typed = lengths.length;
  return {
    typedPrompts: typed,
    pastedPrompts: pasted,
    words: wordsTyped,
    avgWords: ratio(wordsTyped, typed, 1),
    medianWords: median(lengths),
    p90Words: lengths[Math.floor(typed * 0.9)] ?? 0,
    shortShare: ratio(short, typed),
    short,
    topWords: top(words, 40),
    distinctive,
    monthTop,
    constantWords: [...constant],
    openers: top(openers, 12),
    openersCounted: opened,
    favorites: top(favorites, 20).filter((f) => f.n >= 3),
    please,
    thanks,
    swears,
    questions,
    questionShare: ratio(questions, typed),
    byMonth: {
      prompts: month.prompts,
      typed: month.typed,
      words: month.words,
      avgWords: month.words.map((w, i) => ratio(w, month.typed[i]!, 1)),
      medianWords: monthLengths.map((l) => median(l.sort((a, b) => a - b))),
      shortShare: month.short.map((n, i) => ratio(n, month.typed[i]!)),
      please: month.please,
      thanks: month.thanks,
      swears: month.swears,
      questions: month.questions,
    },
    byHour: { avgWords: hourAvg, typed: hourTyped },
    longestAvgHour: longHour >= 0 ? { hour: longHour, avgWords: hourAvg[longHour]!, prompts: hourTyped[longHour]! } : null,
    shortestAvgHour: shortHour >= 0 ? { hour: shortHour, avgWords: hourAvg[shortHour]!, prompts: hourTyped[shortHour]! } : null,
  };
}

// --- interrupts and firsts ----------------------------------------------------------------------
function interrupts(p: Prepared) {
  const byHarness = new Map<string, number>();
  const promptsByHarness = new Map<string, number>();
  const byMonth = zeros(MONTHS);
  const promptsByMonth = zeros(MONTHS);
  for (const i of p.interrupts) {
    bump(byHarness, i.harness);
    byMonth[i.mo]!++;
  }
  for (const x of p.prompts) {
    bump(promptsByHarness, x.harness);
    promptsByMonth[x.mo]!++;
  }
  const total = p.interrupts.length;
  return {
    total,
    perHundredPrompts: ratio(total * 100, p.prompts.length, 1),
    byHarness: top(byHarness, 8).map((x) => ({ id: x.name, name: harnessName(x.name), n: x.n, perHundredPrompts: ratio(x.n * 100, promptsByHarness.get(x.name) ?? 0, 1) })),
    byMonth,
    perHundredByMonth: byMonth.map((n, i) => ratio(n * 100, promptsByMonth[i]!, 1)),
  };
}

function firsts(p: Prepared, era: ReturnType<typeof eras>) {
  let first: PromptEv | null = null;
  const harness = new Map<string, number>();
  for (const x of p.prompts) {
    if (!first || x.ts < first.ts) first = x;
    harness.set(x.harness, Math.min(harness.get(x.harness) ?? Infinity, x.ts));
  }
  return {
    prompt: first ? { date: dayKey(first.ts), time: clock(first.ts), harness: harnessName(first.harness), project: isProject(first.project) ? first.project : null } : null,
    harnesses: [...harness.entries()].sort((a, b) => a[1] - b[1]).map(([id, ts]) => ({ id, name: harnessName(id), date: dayKey(ts) })),
    models: era.modelSpans
      .slice(0, 10)
      .map((m) => ({ id: m.id, label: m.label, vendor: m.vendor, date: m.firstSeen }))
      .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0)),
  };
}

// --- all of it ------------------------------------------------------------------------------------
export function labMetrics(input: LabInput) {
  const p = prepare(input);
  const sw = sweep(p);
  const tok = tokens(p);
  const era = eras(p);
  const turnList = turns(p);
  const task = tasks(p, turnList);
  const rhy = rhythm(p, sw);
  const visibleWords = sum(p.responses.map((x) => x.textWords));
  const wordsTyped = sum(p.prompts.filter((x) => x.dg.wc <= MAX_TYPED_WORDS).map((x) => x.dg.wc));
  // the aggregator's rule: output tokens times 0.75, code and commands included
  const wordsFromAgents = Math.round(tok.output * 0.75);
  const agentHours = sw.agentMs / 3_600_000;
  return {
    meta: {
      year: p.year,
      dataThrough: dayKey(p.dataThrough),
      daysInYear: p.daysInYear,
      weekCount: p.weekCount,
      turnGapMinutes: TURN_GAP_MS / 60_000,
      liveGapMinutes: GAP_MS / 60_000,
      dayStartHour: DAY_START_HOUR,
    },
    tokens: tok,
    eras: era,
    projects: projects(p),
    rhythm: rhy,
    parallel: parallel(p, sw),
    delegation: delegation(p, tok),
    leverage: {
      wordsTyped,
      wordsFromAgents,
      wordsPerWordTyped: ratio(wordsFromAgents, wordsTyped, 1),
      visibleWords,
      visibleWordsPerWordTyped: ratio(visibleWords, wordsTyped, 1),
      toolCallsPerPrompt: ratio(p.tools.length, p.prompts.length, 1),
      responsesPerPrompt: ratio(p.responses.length, p.prompts.length, 1),
      tokensPerPrompt: Math.round(p.prompts.length ? tok.total / p.prompts.length : 0),
      freshTokensPerPrompt: Math.round(p.prompts.length ? tok.fresh / p.prompts.length : 0),
      agentHours: round(agentHours),
      agentHoursPerActiveDay: ratio(agentHours, rhy.activeDays, 1),
      wallHours: round(sw.wallMs / 3_600_000),
      /** agent hours for each hour with one or more sessions live */
      agentHoursPerWallHour: ratio(sw.agentMs, sw.wallMs, 2),
      turnHours: task.totalHours,
      turnHoursPerActiveDay: ratio(task.totalHours, rhy.activeDays, 1),
    },
    tasks: task,
    tools: toolStats(p),
    code: code(p),
    voice: voice(p),
    interrupts: interrupts(p),
    firsts: firsts(p, era),
  };
}

export type Lab = ReturnType<typeof labMetrics>;

/** the lab metrics with the list-price estimate: the `lab` part of wrapped.json */
export function labData(input: LabInput) {
  const lab = labMetrics(input);
  return { ...lab, cost: listPriceCost(lab.tokens.byModel, lab.tokens.byMonthModel, lab.tokens.total) };
}
export type LabData = ReturnType<typeof labData>;
