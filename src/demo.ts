// invented data for the public demo and for design work. no real person behind it.
// it makes records of the kind the collectors return, and counts them with the same code as
// real history, so the demo page always shows every card the way a real page does.
import { aggregate } from "./aggregate/index.ts";
import { labData } from "./aggregate/lab.ts";
import { yearWindow } from "./collect/util.ts";
import { emptyResult, type CollectResult, type Harness, type PromptDigest, type ToolKind, type ToolRec } from "./types.ts";
import type { Wrapped } from "./wrapped.ts";

// a small seeded random so the demo looks the same on every build
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const DAY = 86_400_000;
const HARNESSES: Harness[] = ["claude-code", "codex", "cursor", "antigravity"];
const PROJECTS = ["storefront", "ledger-api", "field-notes", "dotfiles", "trail-map", "lighthouse", "pantry", "weekend-synth", "postcard", "tide-table", "paper-kite", "night-bus"];
const COMMON = "fix test build screenshot agent design again actually simpler ship review button video plan deploy broken layout faster commit clean retry pixel merge screen error version list project".split(" ");
// the words of one month: what the work was about
const THEMES = ["cart checkout price", "invoice ledger export", "notes search sync", "theme font color", "map trail offline", "beacon alert signal", "recipe pantry barcode", "synth chord tempo", "stamp postcard photo", "tide harbor chart", "kite wind string", "route night ticket"].map((t) => t.split(" "));
const SHORT = ["continue", "yes", "ship it", "try again", "go ahead", "looks good", "run the tests", "why"];
const SHELL = "git rg sed bun ls cat jq gh python curl sqlite3 make".split(" ");
const KINDS: [ToolKind, number, string][] = [
  ["shell", 0.45, "Bash"],
  ["read", 0.22, "Read"],
  ["edit", 0.14, "Edit"],
  ["search", 0.09, "Grep"],
  ["mcp", 0.05, "mcp"],
  ["web", 0.02, "WebSearch"],
  ["plan", 0.02, "TodoWrite"],
  ["skill", 0.01, "Skill"],
];
const MCP = ["github", "figma", "linear", "slack"];
const SKILLS = ["code-review", "frontend-design", "release-notes"];
const CHILD_TYPES = ["Explore", "general-purpose", "worker"];

export function demoWrapped(year: number, through = 338): Wrapped {
  const rand = rng(7);
  const { from, to } = yearWindow(year);
  const pick = <T>(list: T[]) => list[Math.floor(rand() * list.length)]!;
  // the first entries of a list come up most
  const zipf = <T>(list: T[]) => list[Math.min(list.length - 1, Math.floor(-Math.log(1 - rand() * 0.98) * (list.length / 4)))]!;
  const results = new Map<Harness, CollectResult>(HARNESSES.map((h) => [h, { ...emptyResult(h), found: true }]));
  const machines = [
    { name: "studio", platform: "darwin" },
    { name: "mini", platform: "darwin" },
    { name: "cloud-box", platform: "linux" },
  ];
  const machineOf = new Map<string, number>();
  let ids = 0;

  const modelOf = (h: Harness, day: number) => {
    if (h === "claude-code") return day < 120 ? "claude-sonnet-5-5" : day < 250 ? "claude-fable-5" : "claude-opus-5-5";
    if (h === "codex") return day < 170 ? "gpt-5.6-sol" : day < 285 ? "gpt-6-astra" : "gpt-6.1-sol";
    return h === "cursor" ? "composer-2" : "gemini-4-pro";
  };
  const otherLab = (h: Harness, day: number) => modelOf(h === "claude-code" ? "codex" : "claude-code", day);

  function digest(day: number): PromptDigest {
    const month = new Date(from + day * DAY).getMonth();
    if (rand() < 0.16) {
      const favorite = zipf(SHORT);
      return { builtin: false, wc: favorite.split(" ").length, please: false, thanks: false, question: favorite === "why", swears: 0, words: [], favorite };
    }
    // prompts get shorter through the year
    const mean = 82 - 44 * (day / through);
    const wc = Math.max(5, Math.round(-Math.log(1 - rand() * 0.995) * mean * 0.8 + 4));
    const words: string[] = [];
    for (let k = 0; k < Math.min(16, Math.ceil(wc / 4)); k++) words.push(rand() < 0.45 ? pick(THEMES[month]!) : zipf(COMMON));
    return { builtin: false, wc, please: rand() < 0.15, thanks: rand() < 0.02, question: rand() < 0.2, swears: rand() < 0.012 ? 1 : 0, words: words.sort() };
  }

  function tool(h: Harness, sessionId: string, ts: number): ToolRec {
    let r = rand();
    let kind = KINDS[0]!;
    for (const k of KINDS) {
      if (r < k[1]) {
        kind = k;
        break;
      }
      r -= k[1];
    }
    const t: ToolRec = { harness: h, sessionId, ts, name: kind[2], kind: kind[0], error: rand() < 0.02 };
    if (t.kind === "shell") {
      const program = zipf(SHELL);
      t.shell = { programs: [program], commit: program === "git" && rand() < 0.12, push: program === "git" && rand() < 0.04 };
    } else if (t.kind === "edit") {
      t.filePath = `f${Math.floor(rand() * 2400)}`;
      t.linesAdded = 1 + Math.floor(rand() * 60);
      t.linesRemoved = Math.floor(rand() * 26);
    } else if (t.kind === "mcp") {
      t.mcpServer = zipf(MCP);
      t.name = `mcp__${t.mcpServer}__call`;
    } else if (t.kind === "skill") t.skill = zipf(SKILLS);
    return t;
  }

  // the model works: a few responses, each with tool calls. returns the time of the last one
  function work(h: Harness, sessionId: string, model: string, start: number, steps: number, gapMs: number): number {
    const out = results.get(h)!;
    let ts = start;
    let context = 40_000 + rand() * 60_000;
    for (let k = 0; k < steps && ts < to - 60_000; k++) {
      ts += (0.4 + rand() * 1.2) * gapMs;
      context = Math.min(900_000, context * (1.02 + rand() * 0.06));
      out.responses.push({ harness: h, sessionId, ts, model, input: Math.round(200 + rand() * 2600), output: Math.round(150 + rand() * 900), cacheRead: Math.round(context), cacheWrite: Math.round(rand() < 0.2 ? context * 0.08 : 600), textWords: Math.round(20 + rand() * 160) });
      for (let n = Math.floor(rand() * 3.4); n > 0; n--) out.tools.push(tool(h, sessionId, ts + 1000 + rand() * 4000));
    }
    return ts;
  }

  function spawn(h: Harness, parentId: string, parentModel: string, ts: number, day: number, project: string, depth: number): number {
    const out = results.get(h)!;
    const id = `demo-${++ids}`;
    const childModel = rand() < 0.1 ? otherLab(h, day) : parentModel;
    out.spawns.push({ harness: h, sessionId: parentId, ts, parentModel, childModel, childType: zipf(CHILD_TYPES), childSessionId: id });
    out.tools.push({ harness: h, sessionId: parentId, ts, name: "Agent", kind: "agent" });
    let end = work(h, id, childModel, ts + 4000, 3 + Math.floor(rand() * 10), 38_000);
    if (depth < 2 && rand() < 0.16) for (let n = 1 + Math.floor(rand() * 3); n > 0; n--) end = Math.max(end, spawn(h, id, childModel, ts + 20_000 + rand() * 60_000, day, project, depth + 1));
    out.sessions.push({ harness: h, id, startedAt: ts, endedAt: end, project, isSubagent: true, parentId });
    machineOf.set(id, machineOf.get(parentId) ?? 0);
    return end;
  }

  const hourShape = [9, 5, 3, 1, 0, 1, 2, 6, 14, 30, 44, 48, 36, 40, 50, 52, 46, 38, 28, 26, 34, 40, 32, 18];
  const hourSum = hourShape.reduce((a, b) => a + b, 0);
  let prCount = 0;
  for (let day = 0; day <= through; day++) {
    const dayStart = new Date(year, 0, 1 + day).getTime();
    const weekday = (new Date(dayStart).getDay() + 6) % 7;
    const ramp = 0.3 + (day / 365) * 1.15;
    if (rand() < 0.07) continue;
    let left = Math.round((weekday >= 5 ? 9 : 27) * ramp * (0.4 + rand() * 1.2) * (rand() < 0.04 ? 3 : 1));
    while (left > 0) {
      const era = day < 70 ? [0.2, 0.2, 0.6, 0] : day < 190 ? [0.55, 0.25, 0.15, 0.05] : [0.5, 0.42, 0.03, 0.05];
      let r = rand();
      let hi = 0;
      while (hi < 3 && r > era[hi]!) r -= era[hi++]!;
      const h = HARNESSES[hi]!;
      const out = results.get(h)!;
      const model = modelOf(h, day);
      // a project has its season: the list moves through the year
      const project = PROJECTS[Math.min(PROJECTS.length - 1, Math.floor(-Math.log(1 - rand() * 0.97) * 1.6 + (day / through) * 5 * rand()))]!;
      const id = `demo-${++ids}`;
      machineOf.set(id, day > 200 && rand() < 0.05 ? 2 : rand() < 0.25 ? 1 : 0);
      let hr = rand() * hourSum;
      let hour = 0;
      while (hour < 23 && hr > hourShape[hour]!) hr -= hourShape[hour++]!;
      let ts = dayStart + hour * 3_600_000 + rand() * 3_600_000;
      const start = ts;
      let end = ts;
      const size = Math.min(left, 2 + Math.floor(rand() * 9));
      for (let k = 0; k < size && ts < to - 3_600_000; k++) {
        out.prompts.push({ harness: h, sessionId: id, ts, text: "", digest: digest(day) });
        // now and then one prompt starts a run of hours
        const long = day > 120 && rand() < 0.006;
        end = Math.max(end, work(h, id, model, ts, long ? 10 + Math.floor(rand() * rand() * 260) : 1 + Math.floor(rand() * 5), long ? 110_000 : 40_000));
        if (day > 140 && rand() < 0.02 + 0.1 * ((day - 140) / through)) {
          const team = rand() < 0.012 ? 6 + Math.floor(rand() * 10) : 1 + Math.floor(rand() * 4);
          for (let n = 0; n < team; n++) end = Math.max(end, spawn(h, id, model, ts + 6000 + rand() * 90_000, day, project, 1));
        }
        if (rand() < 0.013) out.interrupts.push({ harness: h, sessionId: id, ts: ts + 20_000 });
        ts = Math.max(ts, end - (long ? 0 : 20_000)) + 60_000 + rand() * 360_000;
      }
      if (rand() < 0.03) out.prs.push({ harness: h, sessionId: id, ts: end, url: `https://github.com/example/${project}/pull/${++prCount}` });
      out.sessions.push({ harness: h, id, startedAt: start, endedAt: end, project });
      left -= size;
    }
  }
  for (const r of results.values()) {
    for (const list of [r.prompts, r.responses, r.tools, r.spawns, r.interrupts, r.prs] as { ts: number }[][]) list.sort((a, b) => a.ts - b.ts);
    const first = r.responses[0]?.ts;
    const last = r.responses.at(-1)?.ts;
    if (first !== undefined && last !== undefined) r.coverage = { from: first, to: last };
  }
  const all = [...results.values()];
  const home = "/home/demo";
  const wrapped = aggregate({ year, from, to, home, results: all, t3: null, machines, machineOf });
  wrapped.lab = labData({ year, home, results: all, t3: null });
  wrapped.meta.demo = true;
  return wrapped;
}
