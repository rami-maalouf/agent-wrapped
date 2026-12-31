// mixes every collector's records into one wrapped.json.
// this is the only place that knows about more than one harness.
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { CollectResult, T3Result } from "../types.ts";
import type { MachineInfo } from "../fleet.ts";
import type { NameCount, Wrapped } from "../wrapped.ts";
import { harnessOfProvider, mergeT3 } from "./merge.ts";
import { modelInfo, vendorOfProvider } from "./models.ts";
import { pickArchetype } from "./archetype.ts";
import { BUILTIN, MAX_TYPED_WORDS, digestPrompt, digestShell } from "./digest.ts";

export const HARNESS_NAMES: Record<string, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  cursor: "Cursor",
  antigravity: "Antigravity",
  "gemini-cli": "Gemini CLI",
  devin: "Devin",
  opencode: "OpenCode",
  t3: "T3 Code",
};

// a session counts as active while its events are at most this far apart
const GAP_MS = 5 * 60_000;
// one lone event still counts as a little work
const TAIL_MS = 30_000;

const pad = (n: number) => String(n).padStart(2, "0");
const dayKey = (ts: number) => {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

function top(map: Map<string, number>, n: number): NameCount[] {
  return [...map.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, n)
    .map(([name, count]) => ({ name, n: count }));
}
const bump = (map: Map<string, number>, key: string, by = 1) => map.set(key, (map.get(key) ?? 0) + by);

// --- project names -----------------------------------------------------------
// names that a folder or a tool gives to work that has no project: the home folder, the root of the
// disk, and the scratch folder of t3 code, which t3 lists as a project with the title "No project".
// the check is by name, because an export from another machine holds names and no paths.
const NOT_PROJECTS = new Set(["~", "/", "no project"]);
export const isProject = (name: string | null | undefined): name is string => !!name && !NOT_PROJECTS.has(name.trim().toLowerCase());

// a cwd becomes a project name: the main repo's folder name, also for worktrees.
const projectCache = new Map<string, string>();
function projectOf(cwd: string | undefined, home: string): string | null {
  if (!cwd) return null;
  const hit = projectCache.get(cwd);
  if (hit !== undefined) return hit;
  let name = basename(cwd) || cwd;
  if (cwd === home) name = "~";
  let p = cwd;
  for (let i = 0; i < 12 && p !== "/" && p !== home; i++) {
    const git = join(p, ".git");
    if (existsSync(git)) {
      name = basename(p);
      try {
        if (statSync(git).isFile()) {
          // a worktree: ".git" is a file that points into the main repo
          const m = readFileSync(git, "utf8").match(/gitdir:\s*(.+?)\/\.git\/worktrees\//);
          if (m) name = basename(m[1]!);
        }
      } catch {
        // keep the folder name
      }
      break;
    }
    p = dirname(p);
  }
  projectCache.set(cwd, name);
  return name;
}

// --- active time -------------------------------------------------------------
function activeIntervals(times: number[]): [number, number][] {
  if (!times.length) return [];
  times.sort((a, b) => a - b);
  const out: [number, number][] = [];
  let start = times[0]!;
  let prev = start;
  for (let i = 1; i < times.length; i++) {
    const t = times[i]!;
    if (t - prev > GAP_MS) {
      out.push([start, prev + TAIL_MS]);
      start = t;
    }
    prev = t;
  }
  out.push([start, prev + TAIL_MS]);
  return out;
}

/** a path on this machine -> its project name. a t3 project root keeps that project's name, so one project has one name. */
export function projectResolver(t3: T3Result | null, home: string): (cwd: string | undefined) => string | undefined {
  const roots = [...new Map((t3?.threads ?? []).filter((t) => t.projectRoot && t.project).map((t) => [t.projectRoot!, t.project!])).entries()].sort((a, b) => b[0].length - a[0].length);
  return (cwd) => {
    if (!cwd) return undefined;
    for (const [root, name] of roots) if (cwd === root || cwd.startsWith(`${root}/`)) return name;
    return projectOf(cwd, home) ?? undefined;
  };
}

export interface AggregateInput {
  year: number;
  from: number;
  to: number;
  home: string;
  results: CollectResult[];
  t3: T3Result | null;
  /** set when the records come from more than one machine */
  machines?: MachineInfo[];
  /** session id -> index into machines */
  machineOf?: Map<string, number>;
}

export function aggregate(input: AggregateInput): Wrapped {
  const { year, from, t3, home } = input;
  const merged = mergeT3(input.results, t3);
  const results = merged.results;
  const yearStart = new Date(year, 0, 1).getTime();
  const daysInYear = Math.round((new Date(year + 1, 0, 1).getTime() - yearStart) / 86_400_000);
  const dayIndex = (ts: number) => {
    const d = new Date(ts);
    return Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() - yearStart) / 86_400_000);
  };

  // t3 crosswalk: which native sessions did t3 start, and for which project
  const t3Thread = new Map((t3?.threads ?? []).map((t) => [t.id, t]));
  const t3Native = merged.threadOf;

  const localProject = projectResolver(t3, home);

  const sessionKey = (h: string, id: string) => `${h}\u0000${id}`;
  const sessionProject = new Map<string, string>();
  const sessionTimes = new Map<string, number[]>();
  const sessionHarness = new Map<string, string>();
  const touch = (h: string, id: string, ts: number) => {
    const k = sessionKey(h, id);
    let arr = sessionTimes.get(k);
    if (!arr) sessionTimes.set(k, (arr = []));
    arr.push(ts);
  };

  // per machine, when the records come from more than one
  const machines = input.machines ?? [];
  const mstats = machines.map(() => ({ prompts: 0, tokens: 0, toolCalls: 0, sessions: new Set<string>(), days: new Set<number>() }));
  const mstat = (sessionId: string) => mstats[input.machineOf?.get(sessionId) ?? -1];

  let subagentSessions = 0;
  let nativeFromT3 = 0;
  let nativeTotal = 0;
  for (const r of results) {
    for (const s of r.sessions) {
      const k = sessionKey(s.harness, s.id);
      sessionHarness.set(k, s.harness);
      if (s.isSubagent) subagentSessions++;
      else {
        nativeTotal++;
        if (merged.owned.has(s.id)) nativeFromT3++;
      }
      const thread = t3Thread.get(t3Native.get(s.id) ?? "");
      const project = thread?.project ?? s.project ?? localProject(s.cwd);
      if (project) sessionProject.set(k, project);
    }
  }

  // --- prompts ---------------------------------------------------------------
  const dayPrompts = new Array<number>(daysInYear).fill(0);
  const dayHarness: Map<string, number>[] = Array.from({ length: daysInYear }, () => new Map());
  const hours = new Array<number>(24).fill(0);
  const weekHours = Array.from({ length: 7 }, () => new Array<number>(24).fill(0));
  const perHarness = new Map<string, { prompts: number; sessions: Set<string>; responses: number; tools: number; tokens: number; out: number; first: number; days: Set<number> }>();
  const hstat = (h: string) => {
    let s = perHarness.get(h);
    if (!s) perHarness.set(h, (s = { prompts: 0, sessions: new Set(), responses: 0, tools: 0, tokens: 0, out: 0, first: Infinity, days: new Set() }));
    return s;
  };
  const projPrompts = new Map<string, number>();
  const projSessions = new Map<string, Set<string>>();
  const projHarness = new Map<string, Set<string>>();
  const wordCounts = new Map<string, number>();
  const favorites = new Map<string, number>();
  const promptWords: number[] = [];
  let prompts = 0;
  let wordsTyped = 0;
  let please = 0;
  let thanks = 0;
  let swears = 0;
  let questions = 0;
  let attachments = 0;
  let longest: { words: number; date: string } | null = null;
  let latestNight: { score: number; date: string; time: string } | null = null;
  let dataThrough = from;

  for (const r of results) {
    for (const p of r.prompts) {
      if (p.click) continue;
      const dg = p.digest ?? digestPrompt(p.text ?? "");
      if (dg.builtin) continue;
      prompts++;
      dataThrough = Math.max(dataThrough, p.ts);
      const d = new Date(p.ts);
      const di = dayIndex(p.ts);
      if (di >= 0 && di < daysInYear) {
        dayPrompts[di]!++;
        bump(dayHarness[di]!, p.harness);
      }
      hours[d.getHours()]!++;
      weekHours[(d.getDay() + 6) % 7]![d.getHours()]!++;
      const hs = hstat(p.harness);
      hs.prompts++;
      hs.first = Math.min(hs.first, p.ts);
      hs.days.add(di);
      const k = sessionKey(p.harness, p.sessionId);
      hs.sessions.add(k);
      const ms = mstat(p.sessionId);
      if (ms) {
        ms.prompts++;
        ms.sessions.add(k);
        ms.days.add(di);
      }
      touch(p.harness, p.sessionId, p.ts);
      const project = sessionProject.get(k) ?? t3Thread.get(t3Native.get(p.sessionId) ?? "")?.project;
      if (isProject(project)) {
        bump(projPrompts, project);
        if (!projSessions.has(project)) projSessions.set(project, new Set());
        projSessions.get(project)!.add(k);
        if (!projHarness.has(project)) projHarness.set(project, new Set());
        projHarness.get(project)!.add(p.harness);
      }
      attachments += p.attachments ?? 0;

      // the latest night: how far past 9 pm, up to 5 am
      const mins = ((d.getHours() + 24 - 21) % 24) * 60 + d.getMinutes();
      if (mins < 8 * 60 && (!latestNight || mins > latestNight.score)) {
        latestNight = { score: mins, date: dayKey(p.ts), time: `${pad(d.getHours())}:${pad(d.getMinutes())}` };
      }

      // a prompt this long is a paste or an agent's brief, not typing. it still counts as a
      // prompt, but it stays out of the word statistics.
      const wc = dg.wc;
      if (wc > MAX_TYPED_WORDS) continue;
      promptWords.push(wc);
      wordsTyped += wc;
      if (!longest || wc > longest.words) longest = { words: wc, date: dayKey(p.ts) };
      if (dg.please) please++;
      if (dg.thanks) thanks++;
      if (dg.question) questions++;
      swears += dg.swears;
      for (const w of dg.words) bump(wordCounts, w);
      if (dg.favorite) bump(favorites, dg.favorite);
    }
  }

  // --- responses, models, tokens ----------------------------------------------
  const tok = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0 };
  const models = new Map<string, { responses: number; out: number; tokens: number; first: number; last: number }>();
  const weekOf = (ts: number) => Math.max(0, Math.floor((ts - yearStart) / (7 * 86_400_000)));
  const weekCount = Math.ceil(daysInYear / 7);
  const modelWeeks = new Map<string, number[]>();
  let responses = 0;
  let longestTurn: Wrapped["records"]["longestTurn"] = null;
  const sessionModel = new Map<string, string>();
  for (const r of results) {
    for (const x of r.responses) {
      responses++;
      dataThrough = Math.max(dataThrough, x.ts);
      touch(x.harness, x.sessionId, x.ts);
      const sum = (x.input ?? 0) + (x.output ?? 0) + (x.cacheRead ?? 0) + (x.cacheWrite ?? 0);
      tok.input += x.input ?? 0;
      tok.output += x.output ?? 0;
      tok.cacheRead += x.cacheRead ?? 0;
      tok.cacheWrite += x.cacheWrite ?? 0;
      tok.reasoning += x.reasoning ?? 0;
      tok.total += sum;
      const hs = hstat(x.harness);
      hs.responses++;
      hs.tokens += sum;
      hs.out += x.output ?? 0;
      const ms = mstat(x.sessionId);
      if (ms) ms.tokens += sum;
      if (x.model) {
        const id = modelInfo(x.model).id;
        sessionModel.set(sessionKey(x.harness, x.sessionId), id);
        let m = models.get(id);
        if (!m) models.set(id, (m = { responses: 0, out: 0, tokens: 0, first: Infinity, last: 0 }));
        m.responses++;
        m.out += x.output ?? 0;
        m.tokens += sum;
        m.first = Math.min(m.first, x.ts);
        m.last = Math.max(m.last, x.ts);
        let w = modelWeeks.get(id);
        if (!w) modelWeeks.set(id, (w = new Array<number>(weekCount).fill(0)));
        w[Math.min(weekCount - 1, weekOf(x.ts))]! += x.output ?? 0;
      }
      if (x.durationMs && x.durationMs < 12 * 3_600_000) {
        const minutes = x.durationMs / 60_000;
        if (!longestTurn || minutes > longestTurn.minutes) {
          longestTurn = { minutes: Math.round(minutes), date: dayKey(x.ts), harness: HARNESS_NAMES[x.harness] ?? x.harness, model: x.model ? modelInfo(x.model).label : "" };
        }
      }
    }
  }

  // --- tools -------------------------------------------------------------------
  const byKind = new Map<string, number>();
  const toolNames = new Map<string, number>();
  const shell = new Map<string, number>();
  const mcp = new Map<string, number>();
  const skills = new Map<string, number>();
  const files = new Set<string>();
  let toolCalls = 0;
  let toolErrors = 0;
  let shellTotal = 0;
  let edits = 0;
  let linesAdded = 0;
  let linesRemoved = 0;
  let commits = 0;
  let pushes = 0;
  for (const r of results) {
    for (const t of r.tools) {
      if (t.kind === "skill" && BUILTIN.has((t.skill ?? "").replace(/^\//, "").toLowerCase())) continue;
      toolCalls++;
      touch(t.harness, t.sessionId, t.ts);
      hstat(t.harness).tools++;
      const ms = mstat(t.sessionId);
      if (ms) ms.toolCalls++;
      bump(byKind, t.kind);
      if (t.error) toolErrors++;
      if (t.kind === "shell") {
        shellTotal++;
        const sh = t.shell ?? digestShell(t.command ?? "");
        for (const part of sh.programs) bump(shell, part);
        if (sh.commit) commits++;
        if (sh.push) pushes++;
      } else if (t.kind === "mcp") {
        if (t.mcpServer) bump(mcp, t.mcpServer.replace(/^claude_ai_/, "").replace(/_/g, " "));
      } else if (t.kind === "skill") {
        if (t.skill) bump(skills, t.skill.replace(/^\//, ""));
      } else if (t.kind === "edit") {
        edits++;
        if (t.filePath) files.add(t.filePath);
        linesAdded += t.linesAdded ?? 0;
        linesRemoved += t.linesRemoved ?? 0;
      }
      if (t.kind !== "mcp" && t.kind !== "shell") bump(toolNames, t.name);
    }
  }

  // --- delegation --------------------------------------------------------------
  const pairs = new Map<string, number>();
  const types = new Map<string, number>();
  let nativeSpawns = 0;
  let orchestrated = 0;
  let crossVendor = 0;
  const addPair = (fromModel: string | undefined, toModel: string | undefined) => {
    const a = fromModel ? modelInfo(fromModel) : null;
    const b = toModel ? modelInfo(toModel) : a;
    if (!a || !b) return;
    bump(pairs, `${a.id}\u0000${b.id}`);
    if (a.vendor !== b.vendor) crossVendor++;
  };
  // t3 lists the subagents of the sessions it started, with both models. from the day it
  // began to do so, it replaces the native record of those spawns.
  const t3Subs = t3?.subagents ?? [];
  const appOwned = (origin: string) => /app.?owned/i.test(origin);
  const t3NativeFrom = t3Subs.filter((s) => !appOwned(s.origin)).reduce((a, s) => Math.min(a, s.startedAt), Infinity);
  for (const r of results) {
    for (const s of r.spawns) {
      if (merged.owned.has(s.sessionId) && s.ts >= t3NativeFrom) continue;
      nativeSpawns++;
      touch(s.harness, s.sessionId, s.ts);
      if (s.childType) bump(types, s.childType);
      addPair(s.parentModel ?? sessionModel.get(sessionKey(s.harness, s.sessionId)), s.childModel);
    }
  }
  for (const s of t3Subs) {
    if (appOwned(s.origin)) orchestrated++;
    else nativeSpawns++;
    addPair(s.parentModel, s.childModel);
  }

  // --- active time and parallel work ---------------------------------------------
  // sessions of one t3 thread form one group, and t3's run times add exact spans to it.
  // a long tool call leaves no events, so the spans keep that time from being lost.
  const groups = new Map<string, { harness: string; spans: [number, number][] }>();
  const group = (key: string, harness: string) => {
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { harness, spans: [] }));
    return g;
  };
  for (const [k, times] of sessionTimes) {
    const [h, id] = k.split("\u0000") as [string, string];
    const thread = t3Native.get(id);
    group(thread ? `t3\u0000${thread}` : k, h).spans.push(...activeIntervals(times));
  }
  for (const run of t3?.runs ?? []) {
    const a = run.startedAt ?? run.requestedAt;
    const b = run.completedAt;
    if (b && b > a && b - a < 12 * 3_600_000) group(`t3\u0000${run.threadId}`, harnessOfProvider(run.provider) ?? "t3").spans.push([a, b]);
  }
  let agentMs = 0;
  let longestSession: Wrapped["records"]["longestSession"] = null;
  const edges: [number, number][] = [];
  for (const g of groups.values()) {
    g.spans.sort((x, y) => x[0] - y[0]);
    let cur: [number, number] | null = null;
    const flush = () => {
      if (!cur) return;
      agentMs += cur[1] - cur[0];
      edges.push([cur[0], 1], [cur[1], -1]);
      const hoursActive = (cur[1] - cur[0]) / 3_600_000;
      if (!longestSession || hoursActive > longestSession.hours) {
        longestSession = { hours: Math.round(hoursActive * 10) / 10, date: dayKey(cur[0]), harness: HARNESS_NAMES[g.harness] ?? g.harness };
      }
    };
    for (const span of g.spans) {
      if (cur && span[0] <= cur[1]) cur[1] = Math.max(cur[1], span[1]);
      else {
        flush();
        cur = [span[0], span[1]];
      }
    }
    flush();
  }
  edges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let live = 0;
  let wallMs = 0;
  let lastT = 0;
  let peak = 0;
  let peakAt = 0;
  for (const [t, delta] of edges) {
    if (live > 0) wallMs += t - lastT;
    live += delta;
    lastT = t;
    if (live > peak) {
      peak = live;
      peakAt = t;
    }
  }

  // --- streaks and shares ----------------------------------------------------------
  let busiest: Wrapped["records"]["busiestDay"] = null;
  let streak = 0;
  let best = 0;
  let bestEnd = -1;
  let activeDays = 0;
  for (let i = 0; i < daysInYear; i++) {
    const n = dayPrompts[i]!;
    if (n > 0) {
      activeDays++;
      streak++;
      if (streak > best) {
        best = streak;
        bestEnd = i;
      }
      if (!busiest || n > busiest.prompts) busiest = { date: dayKey(yearStart + i * 86_400_000 + 43_200_000), prompts: n };
    } else streak = 0;
  }
  const dayDate = (i: number) => dayKey(yearStart + i * 86_400_000 + 43_200_000);
  const share = (pick: (h: number) => boolean) => (prompts ? hours.reduce((a, n, h) => a + (pick(h) ? n : 0), 0) / prompts : 0);
  const weekend = prompts ? (weekHours[5]!.reduce((a, b) => a + b, 0) + weekHours[6]!.reduce((a, b) => a + b, 0)) / prompts : 0;

  // --- models for output -------------------------------------------------------------
  const modelList = [...models.entries()]
    .map(([id, m]) => {
      const info = modelInfo(id);
      return { id, label: info.label, vendor: info.vendor, responses: m.responses, outputTokens: m.out, tokens: m.tokens, share: tok.output ? m.out / tok.output : responses ? m.responses / responses : 0, firstSeen: m.first, lastSeen: m.last };
    })
    .sort((a, b) => b.outputTokens - a.outputTokens || b.responses - a.responses);
  const eraModels = modelList.slice(0, 7);
  const lastWeek = Math.min(weekCount - 1, weekOf(dataThrough));
  const eras = {
    weeks: Array.from({ length: lastWeek + 1 }, (_, i) => yearStart + i * 7 * 86_400_000),
    series: eraModels.map((m) => ({ id: m.id, label: m.label, vendor: m.vendor, values: modelWeeks.get(m.id)!.slice(0, lastWeek + 1) })),
  };

  const harnesses = [...perHarness.entries()]
    .map(([id, s]) => ({
      id,
      name: HARNESS_NAMES[id] ?? id,
      prompts: s.prompts,
      sessions: s.sessions.size,
      responses: s.responses,
      toolCalls: s.tools,
      tokens: s.tokens,
      outputTokens: s.out,
      share: prompts ? s.prompts / prompts : 0,
      firstUse: Number.isFinite(s.first) ? s.first : 0,
      activeDays: s.days.size,
    }))
    .filter((h) => h.prompts > 0 || h.responses > 0)
    .sort((a, b) => b.prompts - a.prompts);

  const projects = top(projPrompts, 8).map((p) => ({
    name: p.name,
    prompts: p.n,
    sessions: projSessions.get(p.name)?.size ?? 0,
    share: prompts ? p.n / prompts : 0,
    harnesses: projHarness.get(p.name)?.size ?? 0,
  }));

  // --- t3 ------------------------------------------------------------------------------
  const t3Providers = new Map<string, number>();
  let peakRuns = 0;
  if (t3) {
    const runEdges: [number, number][] = [];
    for (const run of t3.runs) {
      bump(t3Providers, vendorOfProvider(run.provider));
      const a = run.startedAt ?? run.requestedAt;
      const b = run.completedAt;
      if (b && b > a && b - a < 12 * 3_600_000) runEdges.push([a, 1], [b, -1]);
    }
    runEdges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    let n = 0;
    for (const [, d] of runEdges) {
      n += d;
      if (n > peakRuns) peakRuns = n;
    }
  }
  const t3Prs = new Set((t3?.prs ?? []).map((p) => p.url));
  const allPrs = new Set(t3Prs);
  for (const r of results) for (const p of r.prs) allPrs.add(p.url);

  promptWords.sort((a, b) => a - b);
  const pairList = [...pairs.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([k, n]) => {
      const [a, b] = k.split("\u0000") as [string, string];
      const fa = modelInfo(a);
      const fb = modelInfo(b);
      return { from: fa.label, to: fb.label, fromVendor: fa.vendor, toVendor: fb.vendor, n };
    });

  const wrapped: Wrapped = {
    meta: {
      year,
      generatedAt: Date.now(),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      dataThrough,
      sources: [
        ...results.map((r) => ({ id: r.harness as string, name: HARNESS_NAMES[r.harness] ?? r.harness, found: r.found, coverage: r.coverage ?? null, notes: r.notes })),
        ...(t3 ? [{ id: "t3", name: "T3 Code", found: t3.found, coverage: t3.coverage ?? null, notes: t3.notes }] : []),
      ],
    },
    totals: {
      prompts,
      sessions: [...perHarness.values()].reduce((a, h) => a + h.sessions.size, 0),
      subagentSessions,
      responses,
      toolCalls,
      activeDays,
      agentHours: Math.round(agentMs / 3_600_000),
      wallHours: Math.round(wallMs / 3_600_000),
      tokens: tok,
      wordsTyped,
      // output tokens times 0.75: code and commands included
      wordsFromAgents: Math.round(tok.output * 0.75),
    },
    harnesses,
    models: modelList.slice(0, 12),
    modelCount: modelList.length,
    eras,
    projects,
    projectCount: projPrompts.size,
    days: { prompts: dayPrompts, topHarness: dayHarness.map((m) => top(m, 1)[0]?.name ?? null) },
    hours,
    weekHours,
    records: {
      busiestDay: busiest,
      longestStreak: best ? { days: best, from: dayDate(bestEnd - best + 1), to: dayDate(bestEnd) } : null,
      latestNight: latestNight ? { date: latestNight.date, time: latestNight.time } : null,
      longestSession,
      longestTurn,
      peakParallel: peak ? { count: peak, date: dayKey(peakAt) } : null,
      nightShare: share((h) => h >= 22 || h < 5),
      morningShare: share((h) => h >= 5 && h < 10),
      weekendShare: weekend,
      peakHour: hours.indexOf(Math.max(...hours)),
    },
    voice: {
      words: wordsTyped,
      avgWords: prompts ? Math.round(wordsTyped / prompts) : 0,
      medianWords: promptWords.length ? promptWords[Math.floor(promptWords.length / 2)]! : 0,
      longest,
      topWords: top(wordCounts, 24),
      favorites: top(favorites, 8).filter((f) => f.n >= 3),
      please,
      thanks,
      swears,
      questions,
      attachments,
    },
    tools: {
      total: toolCalls,
      perPrompt: prompts ? Math.round((toolCalls / prompts) * 10) / 10 : 0,
      byKind: top(byKind, 10),
      top: top(toolNames, 10),
      shell: top(shell, 12),
      shellTotal,
      mcp: top(mcp, 8),
      skills: top(skills, 8),
      errors: toolErrors,
    },
    code: { edits, filesEdited: files.size, linesAdded, linesRemoved, commits, pushes, prs: allPrs.size },
    delegation: {
      spawns: nativeSpawns + orchestrated,
      native: nativeSpawns,
      orchestrated,
      crossVendor,
      pairs: pairList,
      types: top(types, 8),
    },
    t3: {
      found: !!t3?.found,
      threads: t3?.threads.length ?? 0,
      humanThreads: t3?.threads.filter((t) => !t.isChild).length ?? 0,
      runs: t3?.runs.length ?? 0,
      providers: top(t3Providers, 6),
      prs: t3Prs.size,
      scheduleRuns: t3?.schedules.runCount ?? 0,
      worktrees: t3?.threads.filter((t) => t.hasWorktree).length ?? 0,
      peakRuns,
      sessionShare: nativeTotal ? nativeFromT3 / nativeTotal : 0,
      promptShare: prompts ? merged.stats.promptsFromT3 / prompts : 0,
    },
    chaos: {
      interrupts: results.reduce((a, r) => a + r.interrupts.length, 0),
      perHundredPrompts: 0,
    },
    archetype: { id: "", name: "", line: "", reasons: [], runnerUp: null },
  };
  if (machines.length > 1) {
    // the share is of tokens: a machine that only runs agents has no typed prompts
    wrapped.machines = machines
      .map((m, k) => {
        const st = mstats[k]!;
        return { name: m.name, platform: m.platform, prompts: st.prompts, sessions: st.sessions.size, tokens: st.tokens, toolCalls: st.toolCalls, activeDays: st.days.size, share: tok.total ? st.tokens / tok.total : prompts ? st.prompts / prompts : 0 };
      })
      .sort((a, b) => b.share - a.share || b.prompts - a.prompts);
  }
  wrapped.chaos.perHundredPrompts = prompts ? Math.round((wrapped.chaos.interrupts / prompts) * 1000) / 10 : 0;
  wrapped.archetype = pickArchetype(wrapped);
  return wrapped;
}
