// invented data for the public demo and for design work. no real person behind it.
import { pickArchetype } from "./aggregate/archetype.ts";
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

export function demoWrapped(year: number): Wrapped {
  const rand = rng(7);
  const yearStart = new Date(year, 0, 1).getTime();
  const days = 365;
  const through = 338;
  const order = ["claude-code", "codex", "cursor", "antigravity"];
  const prompts: number[] = [];
  const topHarness: (string | null)[] = [];
  for (let i = 0; i < days; i++) {
    if (i > through) {
      prompts.push(0);
      topHarness.push(null);
      continue;
    }
    const weekday = (new Date(yearStart + i * 86_400_000).getDay() + 6) % 7;
    const ramp = 0.35 + (i / days) * 1.3;
    const base = (weekday >= 5 ? 14 : 44) * ramp;
    const off = rand() < 0.07;
    const spike = rand() < 0.04 ? 3.2 : 1;
    const n = off ? 0 : Math.round(base * (0.4 + rand() * 1.2) * spike);
    prompts.push(n);
    const era = i < 70 ? [0.2, 0.2, 0.6, 0] : i < 190 ? [0.55, 0.25, 0.15, 0.05] : [0.5, 0.42, 0.03, 0.05];
    let r = rand();
    let pick = 0;
    while (pick < 3 && r > era[pick]!) r -= era[pick++]!;
    topHarness.push(n ? order[pick]! : null);
  }
  const total = prompts.reduce((a, b) => a + b, 0);

  const hourShape = [9, 5, 3, 1, 0, 1, 2, 6, 14, 30, 44, 48, 36, 40, 50, 52, 46, 38, 28, 26, 34, 40, 32, 18];
  const hs = hourShape.reduce((a, b) => a + b, 0);
  const hours = hourShape.map((h) => Math.round((h / hs) * total));
  const weekHours = Array.from({ length: 7 }, (_, d) => hours.map((h) => Math.round((h / 7) * (d >= 5 ? 0.45 : 1.22))));

  const weeks = Array.from({ length: 49 }, (_, i) => yearStart + i * 7 * 86_400_000);
  const curve = (peak: number, width: number, height: number) => weeks.map((_, i) => Math.round(height * Math.exp(-((i - peak) ** 2) / (2 * width * width)) * (0.8 + rand() * 0.4)));
  const series = [
    { id: "claude-opus-5-5", label: "Opus 5.5", vendor: "Anthropic", values: curve(40, 9, 5200) },
    { id: "gpt-6.1-sol", label: "GPT-6.1 Sol", vendor: "OpenAI", values: curve(36, 5, 2100) },
    { id: "claude-opus-5", label: "Opus 5", vendor: "Anthropic", values: curve(22, 6, 2600) },
    { id: "gpt-6-astra", label: "GPT-6 Astra", vendor: "OpenAI", values: curve(44, 4, 2400) },
    { id: "claude-sonnet-5", label: "Sonnet 5", vendor: "Anthropic", values: curve(8, 6, 1500) },
    { id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", vendor: "Google", values: curve(30, 5, 500) },
    { id: "gpt-5.6-sol", label: "GPT-5.6 Sol", vendor: "OpenAI", values: curve(12, 5, 900) },
  ];
  const sums = series.map((s) => s.values.reduce((a, b) => a + b, 0));
  const responses = sums.reduce((a, b) => a + b, 0);
  const models = series
    .map((s, i) => ({ id: s.id, label: s.label, vendor: s.vendor, responses: sums[i]!, outputTokens: sums[i]! * 410, tokens: sums[i]! * 148_000, share: sums[i]! / responses, firstSeen: yearStart, lastSeen: yearStart + through * 86_400_000 }))
    .sort((a, b) => b.responses - a.responses);

  const share = [0.52, 0.33, 0.11, 0.04];
  const names = ["Claude Code", "Codex", "Cursor", "Antigravity"];
  const harnesses = order.map((id, i) => ({
    id,
    name: names[i]!,
    prompts: Math.round(total * share[i]!),
    sessions: Math.round(2900 * share[i]!),
    responses: Math.round(responses * share[i]!),
    toolCalls: Math.round(412_000 * share[i]!),
    tokens: Math.round(21.4e9 * share[i]!),
    outputTokens: Math.round(71e6 * share[i]!),
    share: share[i]!,
    firstUse: yearStart + i * 40 * 86_400_000,
    activeDays: Math.round(290 * Math.sqrt(share[i]!)),
  }));

  const pshare = [0.31, 0.19, 0.12, 0.08, 0.06, 0.04, 0.03, 0.02];
  const pnames = ["storefront", "ledger-api", "field-notes", "dotfiles", "trail-map", "lighthouse", "pantry", "weekend-synth"];
  const w: Wrapped = {
    meta: { year, generatedAt: Date.now(), timeZone: "America/Denver", dataThrough: yearStart + through * 86_400_000, sources: [], demo: true },
    totals: {
      prompts: total,
      sessions: 2904,
      subagentSessions: 1630,
      responses,
      toolCalls: 412_380,
      activeDays: prompts.filter((n) => n > 0).length,
      agentHours: 2140,
      wallHours: 792,
      tokens: { input: 212e6, output: 71e6, cacheRead: 20.3e9, cacheWrite: 820e6, reasoning: 19e6, total: 21.4e9 },
      wordsTyped: 1_184_000,
      wordsFromAgents: 53_200_000,
    },
    harnesses,
    models,
    modelCount: 17,
    eras: { weeks, series },
    projects: pnames.map((name, i) => ({ name, prompts: Math.round(total * pshare[i]!), sessions: Math.round(2904 * pshare[i]!), share: pshare[i]!, harnesses: 4 - Math.min(3, Math.floor(i / 2)) })),
    projectCount: 41,
    days: { prompts, topHarness },
    hours,
    weekHours,
    records: {
      busiestDay: { date: `${year}-11-05`, prompts: Math.max(...prompts) },
      longestStreak: { days: 47, from: `${year}-09-14`, to: `${year}-10-30` },
      latestNight: { date: `${year}-08-22`, time: "04:12" },
      longestSession: { hours: 9.4, date: `${year}-10-03`, harness: "Claude Code" },
      longestTurn: { minutes: 146, date: `${year}-11-12`, harness: "Codex", model: "GPT-6.1 Sol" },
      peakParallel: { count: 11, date: `${year}-11-05` },
      nightShare: 0.17,
      morningShare: 0.12,
      weekendShare: 0.14,
      peakHour: 15,
    },
    voice: {
      words: 1_184_000,
      avgWords: 83,
      medianWords: 31,
      longest: { words: 2917, date: `${year}-06-18` },
      topWords: "fix,test,build,screenshot,agent,design,again,actually,simpler,ship,review,button,video,plan,deploy,broken,layout,faster,commit,why,clean,retry,pixel,merge".split(",").map((name, i) => ({ name, n: Math.round(4100 / (i + 1.6)) })),
      favorites: [
        { name: "continue", n: 412 },
        { name: "yes", n: 238 },
        { name: "ship it", n: 121 },
        { name: "try again", n: 96 },
        { name: "why", n: 61 },
      ],
      please: 1893,
      thanks: 407,
      swears: 86,
      questions: 3120,
      attachments: 1240,
    },
    tools: {
      total: 412_380,
      perPrompt: 28.9,
      byKind: [
        { name: "shell", n: 201_300 },
        { name: "read", n: 88_200 },
        { name: "edit", n: 52_900 },
        { name: "search", n: 31_400 },
        { name: "mcp", n: 24_800 },
        { name: "agent", n: 3200 },
        { name: "web", n: 6100 },
      ],
      top: [
        { name: "Read", n: 88_200 },
        { name: "Edit", n: 41_000 },
        { name: "Grep", n: 22_100 },
      ],
      shell: "git,rg,sed,bun,ls,cat,jq,gh,python,curl,sqlite3,xcodebuild".split(",").map((name, i) => ({ name, n: Math.round(61_000 / (i + 1.2)) })),
      shellTotal: 201_300,
      mcp: [
        { name: "github", n: 9100 },
        { name: "figma", n: 5200 },
        { name: "linear", n: 4100 },
        { name: "slack", n: 2800 },
      ],
      skills: [
        { name: "code-review", n: 212 },
        { name: "frontend-design", n: 140 },
      ],
      errors: 9210,
    },
    code: { edits: 52_900, filesEdited: 8120, linesAdded: 1_240_000, linesRemoved: 506_000, commits: 3184, pushes: 912, prs: 268 },
    delegation: {
      spawns: 3194,
      native: 2480,
      orchestrated: 714,
      crossVendor: 388,
      pairs: [
        { from: "Opus 5.5", to: "Opus 5.5", fromVendor: "Anthropic", toVendor: "Anthropic", n: 1420 },
        { from: "Opus 5.5", to: "Sonnet 5", fromVendor: "Anthropic", toVendor: "Anthropic", n: 610 },
        { from: "Opus 5.5", to: "GPT-6.1 Sol", fromVendor: "Anthropic", toVendor: "OpenAI", n: 244 },
        { from: "GPT-6.1 Sol", to: "GPT-6.1 Sol", fromVendor: "OpenAI", toVendor: "OpenAI", n: 398 },
        { from: "GPT-6 Astra", to: "Opus 5.5", fromVendor: "OpenAI", toVendor: "Anthropic", n: 144 },
        { from: "Opus 5", to: "Opus 5", fromVendor: "Anthropic", toVendor: "Anthropic", n: 290 },
        { from: "GPT-6 Astra", to: "GPT-6.1 Sol", fromVendor: "OpenAI", toVendor: "OpenAI", n: 88 },
      ],
      types: [
        { name: "Explore", n: 980 },
        { name: "general-purpose", n: 720 },
      ],
    },
    t3: { found: true, threads: 1640, humanThreads: 1120, runs: 6100, providers: [{ name: "Claude", n: 3300 }, { name: "Codex", n: 2500 }, { name: "Cursor", n: 300 }], prs: 142, scheduleRuns: 80, worktrees: 410, peakRuns: 14, sessionShare: 0.62, promptShare: 0.55 },
    chaos: { interrupts: 1204, perHundredPrompts: 8.4 },
    machines: [
      { name: "studio", platform: "darwin", prompts: Math.round(total * 0.74), sessions: 2150, tokens: 13_050_000_000, toolCalls: 301_000, activeDays: 301, share: 0.61 },
      { name: "mini", platform: "darwin", prompts: Math.round(total * 0.26), sessions: 754, tokens: 5_780_000_000, toolCalls: 122_000, activeDays: 188, share: 0.27 },
      { name: "cloud-box", platform: "linux", prompts: 0, sessions: 0, tokens: 2_570_000_000, toolCalls: 44_000, activeDays: 0, share: 0.12 },
    ],
    archetype: { id: "", name: "", line: "", reasons: [], runnerUp: null },
  };
  w.archetype = pickArchetype(w);
  return w;
}
