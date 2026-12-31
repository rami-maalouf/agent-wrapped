// the contract between collectors (one per harness) and the aggregator.
// collectors read one harness store, read-only, and return normalized records.
// the aggregator is the only place that mixes harnesses and computes stats.
//
// rules every collector follows:
// - never write to a harness store. open sqlite read-only.
// - return only records whose timestamp is inside [ctx.from, ctx.to).
// - all timestamps are unix milliseconds (utc).
// - count each real thing once. dedupe replays, forks, streamed snapshots.
// - when a store is missing, return found:false and empty arrays. never throw for a missing store.

export type Harness =
  | "claude-code"
  | "codex"
  | "cursor"
  | "antigravity"
  | "gemini-cli"
  | "devin"
  | "opencode";

export interface CollectContext {
  /** home directory to read from */
  home: string;
  /** inclusive start, unix ms */
  from: number;
  /** exclusive end, unix ms */
  to: number;
  /** progress lines for the terminal; goes to stderr */
  log: (msg: string) => void;
}

/**
 * what the aggregator counts from one prompt. an export file for another machine holds this
 * and not the text, so no sentence leaves the machine it was typed on.
 */
export interface PromptDigest {
  /** a slash command that drives the harness itself: not counted as a prompt */
  builtin: boolean;
  /** words in the prompt */
  wc: number;
  please: boolean;
  thanks: boolean;
  question: boolean;
  swears: number;
  /** the counted words, sorted, with repeats */
  words: string[];
  /** the whole prompt when it is four words or fewer, normalized */
  favorite?: string;
}

/** what the aggregator counts from one shell line */
export interface ShellDigest {
  /** the programs the line runs, e.g. git, rg */
  programs: string[];
  commit: boolean;
  push: boolean;
}

/** one conversation with an agent. a subagent run is its own session with parentId set. */
export interface SessionRec {
  harness: Harness;
  /** the harness's native session id. must be the id other tools (t3) would reference */
  id: string;
  startedAt: number;
  endedAt: number;
  /** working directory at session start, absolute path */
  cwd?: string;
  /** the project name, set when the record comes from another machine (the path means nothing here) */
  project?: string;
  /** git remote url or owner/repo when the store has it */
  repo?: string;
  gitBranch?: string;
  /** true when an agent started this session, not the human */
  isSubagent?: boolean;
  parentId?: string;
}

/** one message typed (or dictated) by the human. not tool results, not injected context, not replays. */
export interface PromptRec {
  harness: Harness;
  sessionId: string;
  ts: number;
  /** the human's text only. strip injected wrappers such as system reminders and pasted tool output markers when you can detect them */
  text: string;
  /** set in an export file, where text is empty */
  digest?: PromptDigest;
  /** count of images or files attached to this prompt */
  attachments?: number;
  /** the human clicked an answer that the agent offered. it is not a prompt, but it starts a run */
  click?: boolean;
}

/** one model response (one api call or one turn, whichever the store records). tokens deduped per response. */
export interface ResponseRec {
  harness: Harness;
  sessionId: string;
  ts: number;
  model?: string;
  /** reasoning effort when the store has it: low, medium, high, ... */
  effort?: string;
  /** fresh (uncached) input tokens */
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  /** reasoning tokens when the store reports them apart from output */
  reasoning?: number;
  /** wall time of the turn in ms when the store has it */
  durationMs?: number;
  /** words of visible assistant text in this response (no thinking, no tool input) */
  textWords?: number;
}

export type ToolKind =
  | "shell" // ran a command
  | "read" // read a file
  | "edit" // wrote or changed a file
  | "search" // grep, glob, file search, code search
  | "web" // web search or fetch
  | "mcp" // any mcp server tool
  | "agent" // started a subagent or delegate
  | "skill" // loaded a skill or ran a slash command
  | "plan" // todo, plan, ask-user tools
  | "other";

export interface ToolRec {
  harness: Harness;
  sessionId: string;
  ts: number;
  /** the tool name as the harness reports it, e.g. Bash, Edit, commandExecution */
  name: string;
  kind: ToolKind;
  /** shell only: the full command line */
  command?: string;
  /** shell only: set in an export file, where command is left out */
  shell?: ShellDigest;
  /** mcp only: the server name */
  mcpServer?: string;
  /** skill only: the skill or slash command name */
  skill?: string;
  /** read and edit only: absolute or repo-relative path */
  filePath?: string;
  /** edit only, when known */
  linesAdded?: number;
  linesRemoved?: number;
  error?: boolean;
}

/** an agent started another agent */
export interface SpawnRec {
  harness: Harness;
  /** the parent session */
  sessionId: string;
  ts: number;
  parentModel?: string;
  childModel?: string;
  /** the subagent type or role when the store has it, e.g. Explore, general-purpose */
  childType?: string;
  childSessionId?: string;
}

/** the human stopped the agent mid-turn */
export interface InterruptRec {
  harness: Harness;
  sessionId: string;
  ts: number;
}

/** a pull request linked to a session */
export interface PrRec {
  harness: Harness;
  sessionId: string;
  ts: number;
  url: string;
}

export interface CollectResult {
  harness: Harness;
  /** false when the harness has no store on this machine */
  found: boolean;
  /** earliest and latest record in the store, any year. tells the reader how complete the year is */
  coverage?: { from: number; to: number };
  sessions: SessionRec[];
  prompts: PromptRec[];
  responses: ResponseRec[];
  tools: ToolRec[];
  spawns: SpawnRec[];
  interrupts: InterruptRec[];
  prs: PrRec[];
  /** plain-english caveats for the methods page, e.g. "transcripts before july were pruned" */
  notes: string[];
  /** parts of the store that could not be read, so the counts are too low */
  problems?: string[];
}

export type Collector = (ctx: CollectContext) => Promise<CollectResult>;

export function emptyResult(harness: Harness): CollectResult {
  return {
    harness,
    found: false,
    sessions: [],
    prompts: [],
    responses: [],
    tools: [],
    spawns: [],
    interrupts: [],
    prs: [],
    notes: [],
  };
}

// ---------------------------------------------------------------------------
// t3 code is not a harness of its own: it drives the other harnesses.
// its collector returns orchestration facts and a crosswalk to native sessions,
// so the aggregator can say which surface a native session came from.
// it must not return prompts, responses or tool calls that a native store also holds.

export interface T3Thread {
  id: string;
  createdAt: number;
  updatedAt: number;
  /** display name of the project the thread belongs to */
  project?: string;
  /** absolute workspace root of that project */
  projectRoot?: string;
  hasWorktree?: boolean;
  /** true when another thread or a schedule started it, not the human */
  isChild?: boolean;
  archived?: boolean;
}

export interface T3Run {
  id: string;
  threadId: string;
  /** provider driver: claudeAgent, codex, cursor, antigravity, ... */
  provider: string;
  model?: string;
  effort?: string;
  requestedAt: number;
  startedAt?: number;
  completedAt?: number;
  status?: string;
}

export interface T3Subagent {
  /** app-owned (t3 delegate) or provider-native */
  origin: string;
  startedAt: number;
  completedAt?: number;
  parentThreadId?: string;
  childThreadId?: string;
  parentModel?: string;
  parentProvider?: string;
  childModel?: string;
  childProvider?: string;
  status?: string;
}

export interface T3Result {
  found: boolean;
  coverage?: { from: number; to: number };
  threads: T3Thread[];
  runs: T3Run[];
  subagents: T3Subagent[];
  /** unique pull request urls linked to threads, with the time of the link or of the thread */
  prs: { url: string; ts: number; threadId: string }[];
  schedules: { total: number; enabled: number; runCount: number };
  /** native session id -> the t3 thread and provider that own it */
  nativeSessions: { nativeId: string; provider: string; threadId: string }[];
  /**
   * messages the human typed into t3. for sessions that t3 started, these are the source of
   * prompts: native transcripts of those sessions hold t3's wrappers and may be pruned.
   */
  userMessages: { threadId: string; ts: number; chars: number; text?: string; digest?: PromptDigest; provider?: string; nativeId?: string; attachments?: number; click?: boolean }[];
  /**
   * t3's own copy of model turns, tool calls and interruptions. the aggregator uses a record only
   * when the native store no longer has that session (native stores prune old transcripts).
   */
  turns?: T3Turn[];
  tools?: T3Tool[];
  interrupts?: { threadId: string; nativeId?: string; provider: string; ts: number }[];
  notes: string[];
}

export interface T3Turn {
  threadId: string;
  /** the native session id of the provider thread this turn ran in */
  nativeId?: string;
  provider: string;
  ts: number;
  model?: string;
  effort?: string;
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  reasoning?: number;
  durationMs?: number;
  textWords?: number;
}

export interface T3Tool {
  threadId: string;
  nativeId?: string;
  provider: string;
  ts: number;
  name: string;
  kind: ToolKind;
  command?: string;
  shell?: ShellDigest;
  mcpServer?: string;
  skill?: string;
  filePath?: string;
  linesAdded?: number;
  linesRemoved?: number;
  error?: boolean;
}

export type T3Collector = (ctx: CollectContext) => Promise<T3Result>;
