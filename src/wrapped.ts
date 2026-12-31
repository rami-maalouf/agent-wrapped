import type { LabData } from "./aggregate/lab.ts";
// the shape of wrapped.json: everything the site needs, and nothing raw.
// no prompt text leaves the aggregator, except single words and very short repeated prompts.

export interface Problem {
  name: string;
  why: string;
}

export interface NameCount {
  name: string;
  n: number;
}

export interface HarnessStat {
  id: string;
  name: string;
  prompts: number;
  sessions: number;
  responses: number;
  toolCalls: number;
  tokens: number;
  outputTokens: number;
  /** share of all prompts, 0..1 */
  share: number;
  firstUse: number;
  activeDays: number;
}

export interface ModelStat {
  id: string;
  label: string;
  vendor: string;
  responses: number;
  outputTokens: number;
  tokens: number;
  share: number;
  firstSeen: number;
  lastSeen: number;
}

export interface Wrapped {
  /** the metrics that the cards draw from. see aggregate/lab.ts */
  lab?: LabData;
  meta: {
    year: number;
    generatedAt: number;
    timeZone: string;
    /** last moment with data, so a december run can say "so far" */
    dataThrough: number;
    sources: {
      id: string;
      name: string;
      found: boolean;
      coverage: { from: number; to: number } | null;
      notes: string[];
    }[];
    demo?: boolean;
    /** machines and stores that could not be read, so the totals are too low */
    problems?: Problem[];
  };
  totals: {
    prompts: number;
    sessions: number;
    subagentSessions: number;
    responses: number;
    toolCalls: number;
    activeDays: number;
    /** sum of active time over all sessions, agents included */
    agentHours: number;
    /** wall-clock time with one or more sessions active */
    wallHours: number;
    tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; reasoning: number; total: number };
    wordsTyped: number;
    wordsFromAgents: number;
  };
  harnesses: HarnessStat[];
  models: ModelStat[];
  modelCount: number;
  /** weekly response counts for the top models, for the era chart */
  eras: { weeks: number[]; series: { id: string; label: string; vendor: string; values: number[] }[] };
  projects: { name: string; prompts: number; sessions: number; share: number; harnesses: number }[];
  projectCount: number;
  /** one entry per day of the year, index 0 = jan 1 */
  days: { prompts: number[]; topHarness: (string | null)[] };
  /** prompts by local hour */
  hours: number[];
  /** prompts by weekday (0 = monday) and hour */
  weekHours: number[][];
  records: {
    busiestDay: { date: string; prompts: number } | null;
    longestStreak: { days: number; from: string; to: string } | null;
    latestNight: { date: string; time: string } | null;
    longestSession: { hours: number; date: string; harness: string } | null;
    longestTurn: { minutes: number; date: string; harness: string; model: string } | null;
    peakParallel: { count: number; date: string } | null;
    nightShare: number;
    morningShare: number;
    weekendShare: number;
    peakHour: number;
  };
  voice: {
    words: number;
    avgWords: number;
    medianWords: number;
    longest: { words: number; date: string } | null;
    topWords: NameCount[];
    favorites: NameCount[];
    please: number;
    thanks: number;
    swears: number;
    questions: number;
    attachments: number;
  };
  tools: {
    total: number;
    perPrompt: number;
    byKind: NameCount[];
    top: NameCount[];
    shell: NameCount[];
    shellTotal: number;
    mcp: NameCount[];
    skills: NameCount[];
    errors: number;
  };
  code: {
    edits: number;
    filesEdited: number;
    linesAdded: number;
    linesRemoved: number;
    commits: number;
    pushes: number;
    prs: number;
  };
  delegation: {
    spawns: number;
    native: number;
    orchestrated: number;
    crossVendor: number;
    pairs: { from: string; to: string; fromVendor: string; toVendor: string; n: number }[];
    types: NameCount[];
  };
  t3: {
    found: boolean;
    threads: number;
    humanThreads: number;
    runs: number;
    providers: NameCount[];
    prs: number;
    scheduleRuns: number;
    worktrees: number;
    peakRuns: number;
    /** share of native sessions that t3 started, 0..1 */
    sessionShare: number;
    /** share of all prompts that were typed into t3, 0..1 */
    promptShare: number;
  };
  chaos: { interrupts: number; perHundredPrompts: number };
  /** only when the page counts more than one machine. sessions are those with a prompt. share is of all tokens, 0..1 */
  machines?: { name: string; platform: string; prompts: number; sessions: number; tokens: number; toolCalls: number; activeDays: number; share: number }[];
  /** the one thing you need to do. score is 1 where the habit counts as "a lot" */
  need: {
    id: string;
    name: string;
    line: string;
    score: number;
    runnerUp: string | null;
  };
}
