// codex collector. reads ~/.codex, read-only:
// - state_N.sqlite: threads (cwd, git, model, effort), spawn edges, pull request attachments
// - thread_history_N.sqlite: typed items (user messages, commands, mcp calls, file changes) and turns
// - sessions/**/rollout-*.jsonl{,.zst} and archived_sessions: session meta, turn context, token usage
//
// the typed sqlite projection is the source for prompts and tools. the rollouts are the source for
// tokens. when the projection is missing, prompts and tools come from the rollouts' item_completed events.
import type { Database } from "bun:sqlite";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type {
  CollectContext,
  CollectResult,
  Collector,
  InterruptRec,
  PromptRec,
  PrRec,
  ResponseRec,
  SessionRec,
  SpawnRec,
  ToolKind,
  ToolRec,
} from "../types";
import { emptyResult } from "../types";
import { countWords, eachJsonLine, openReadOnly, summarize, toMs, walk, yearWindow } from "./util";

const HARNESS = "codex" as const;

// a relayed message arrives after the tool call that sent it. short texts ("continue") need a tight window
const RELAY_SKEW_MS = 5_000;
const SHORT_RELAY_MS = 5 * 60_000;
const LONG_RELAY_MS = 3_600_000;

const DB_ATTEMPTS = 3;
const DB_RETRY_MS = 500;

// ---------------------------------------------------------------------------
// file discovery

/** the file with the highest version number, e.g. state_5.sqlite over state_4.sqlite */
function newestVersioned(dir: string, prefix: string): string | null {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return null;
  }
  const re = new RegExp(`^${prefix}_(\\d+)\\.sqlite$`);
  let best: string | null = null;
  let bestVersion = -1;
  for (const name of names) {
    const m = name.match(re);
    if (m && Number(m[1]) > bestVersion) {
      bestVersion = Number(m[1]);
      best = join(dir, name);
    }
  }
  return best;
}

interface RolloutFile {
  path: string;
  /** local time in the file name; sorts by creation */
  stamp: string;
  sessionId: string;
  /** a long thread is split into segments: rollout-<stamp>-<session>_<segment>.jsonl */
  segmentId?: string;
}

const ROLLOUT_NAME =
  /^rollout-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2})-([0-9a-f-]{36})(?:_([0-9a-f-]{36}))?\.jsonl(?:\.zst)?$/;

function listRollouts(root: string): RolloutFile[] {
  const isRollout = (p: string) => ROLLOUT_NAME.test(basename(p));
  const paths = [...walk(join(root, "sessions"), isRollout), ...walk(join(root, "archived_sessions"), isRollout)];
  const byStem = new Map<string, RolloutFile>();
  for (const path of paths) {
    const name = basename(path);
    const m = name.match(ROLLOUT_NAME)!;
    // the same rollout can exist plain and compressed, or active and archived. read it once
    const stem = name.replace(/\.zst$/, "");
    if (!byStem.has(stem)) byStem.set(stem, { path, stamp: m[1], sessionId: m[2], segmentId: m[3] });
  }
  return [...byStem.values()].sort((a, b) => (a.stamp < b.stamp ? -1 : a.stamp > b.stamp ? 1 : a.path < b.path ? -1 : 1));
}

// ---------------------------------------------------------------------------
// small helpers

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);

function all(db: Database, sql: string): any[] {
  return db.query(sql).all() as any[];
}

function hasTable(db: Database, name: string): boolean {
  try {
    return all(db, `select 1 from sqlite_master where type='table' and name='${name}'`).length > 0;
  } catch {
    return false;
  }
}

/**
 * turn ids are uuids and global, so a fork's copy of a turn can be recognized. rollouts migrated from old
 * versions number their turns per file ("rollout-8"); those ids are scoped to the session.
 */
function scopedTurn(sessionId: string, turnId: string): string {
  return turnId.length >= 32 ? turnId : `${sessionId}:${turnId}`;
}

function lineCount(text: string): number {
  if (!text) return 0;
  const n = text.split("\n").length;
  return text.endsWith("\n") ? n - 1 : n;
}

/** lines added and removed by one file change. update diffs are unified hunks; add and delete carry the file content */
function diffStat(kind: string | undefined, diff: string): { added: number; removed: number } {
  if (kind === "add") return { added: lineCount(diff), removed: 0 };
  if (kind === "delete") return { added: 0, removed: lineCount(diff) };
  let added = 0;
  let removed = 0;
  let inHunk = false;
  for (const line of diff.split("\n")) {
    if (line.startsWith("@@")) inHunk = true;
    else if (!inHunk) continue; // file headers before the first hunk
    else if (line.startsWith("+")) added++;
    else if (line.startsWith("-")) removed++;
  }
  return { added, removed };
}

// ---------------------------------------------------------------------------
// prompts: keep what the human typed, drop what a program or an agent sent

/** user messages that a harness or an agent wrote. the whole message is dropped */
const INJECTED: [RegExp, string][] = [
  // t3 code relays
  [/^\[T3 Code: [^\]]*\bnot (from )?the user\b[^\]]*\]/, "agent message relayed by t3"],
  [/^Delegated task node:/, "delegated task result"],
  [/^Background command completed \(exit /, "background command notice"],
  [/^Note: the T3 server restarted, and this background work was cancelled/, "background command notice"],
  [/^Update on pull request #\d+ \(/, "pull request watch notice"],
  [/^Continue where you left off\.$/, "resume notice"],
  // codex's own injections
  [/^PLEASE IMPLEMENT THIS PLAN:/, "plan mode button"],
  [/^<environment_context>/, "environment context"],
  [/^<user_instructions>/, "user instructions"],
  [/^<turn_aborted>/, "turn aborted marker"],
  [/^<subagent_notification>/, "subagent notification"],
  [/^# AGENTS\.md instructions for /, "agents.md injection"],
];

/** first lines of a brief that an agent wrote for another agent. the thread is then agent-started */
const AGENT_BRIEF: RegExp[] = [
  /^Act as the [A-Za-z][A-Za-z -]* sub-agent for this task\./,
  /^You are (a|an|the) (generic |independent |read-only |leaf )/i,
  /^You are the \*\*/,
  /^You are helping /,
  /^Generic read-only /,
];

export interface CleanPrompt {
  text: string;
  /** files that a wrapper names: "files mentioned by the user" entries and attachments saved to disk */
  files: number;
}

/**
 * strip harness wrappers from one user message. returns null when the whole message is harness or agent content.
 * `reason` is filled for a dropped message.
 */
export function cleanPrompt(raw: string, reason?: { why?: string }): CleanPrompt | null {
  let text = raw.trim();
  let files = 0;

  // ambient ui state and host app instructions that sit around the request
  text = text.replace(/<in-app-browser-context[\s\S]*?<\/in-app-browser-context>/g, "");
  text = text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "");
  text = text.replace(/<system_instruction>[\s\S]*?<\/system_instruction>/g, "");
  text = text.trim().replace(/^## My request:\s*/, "").trim();

  // t3 code saves attachments to disk and names them in the text
  const saved = text.match(/^\[Attached [^\n]* is saved at: [^\n]*\]$/gm);
  if (saved) {
    files += saved.length;
    text = text
      .replace(/^\[Attached [^\n]* is saved at: [^\n]*\]$/gm, "")
      .replace(/^\[User attached one or more files without additional text\.[^\]\n]*\]/, "")
      .trim();
  }

  // ide, browser and file wrappers: the human's words come after the last "my request" heading
  if (/^# (Context from my IDE setup|Files mentioned by the user|In app browser):/.test(text) || text.startsWith("## My request for Codex:")) {
    const marker = "## My request for Codex:";
    const at = text.lastIndexOf(marker);
    const head = at === -1 ? text : text.slice(0, at);
    const filesBlock = head.split("# Files mentioned by the user:")[1];
    if (filesBlock) files += (filesBlock.match(/^## .+: .+$/gm) ?? []).length;
    text = at === -1 ? "" : text.slice(at + marker.length).trim();
  }

  // answers to a question the agent asked: keep only the answers
  const reply = text.match(/^<send_user_message_question_reply>\s*([\s\S]*?)\s*<\/send_user_message_question_reply>$/);
  if (reply) {
    try {
      const answers = JSON.parse(reply[1]) as { answer?: unknown }[];
      text = answers
        .map((a) => (typeof a.answer === "string" ? a.answer : Array.isArray(a.answer) ? a.answer.join(", ") : ""))
        .filter(Boolean)
        .join("\n")
        .trim();
    } catch {
      text = "";
    }
  }

  for (const [re, why] of INJECTED) {
    if (re.test(text)) {
      if (reason) reason.why = why;
      return null;
    }
  }
  for (const re of AGENT_BRIEF) {
    if (re.test(text)) {
      if (reason) reason.why = "agent brief";
      return null;
    }
  }
  return { text, files };
}

/** one line of text for matching: whitespace collapsed. long texts are matched on their last 160 characters, so a header that the relay adds does not matter */
function matchKey(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= 160 ? flat : flat.slice(-160);
}

/** the texts an agent passed to a tool that starts or messages another thread (t3 delegate_task, t3_thread_send, create_threads, ...) */
function sentTexts(args: any): string[] {
  const out: string[] = [];
  if (!args || typeof args !== "object") return out;
  for (const key of ["message", "task", "prompt"]) if (typeof args[key] === "string") out.push(args[key]);
  if (Array.isArray(args.threads)) {
    for (const t of args.threads) for (const key of ["message", "task", "prompt"]) if (typeof t?.[key] === "string") out.push(t[key]);
  }
  return out;
}

/** a reply to an agent's question starts with the question. keep the human's answer only */
function stripQuestions(raw: string, questions: Set<string> | undefined): string {
  if (!questions) return raw;
  let text = raw.trim();
  let found = false;
  for (const q of questions) {
    if (text.startsWith(q)) found = true;
  }
  if (!found) return raw;
  for (const q of questions) text = text.split(q).join("\n");
  return text.replace(/\n{3,}/g, "\n\n").trim();
}

function isAgentBrief(raw: string): boolean {
  const text = raw.trim();
  return AGENT_BRIEF.some((re) => re.test(text));
}

// ---------------------------------------------------------------------------
// collector state

interface Sess {
  id: string;
  startedAt: number;
  /** last activity seen in rollouts or typed items */
  endedAt: number;
  /** threads.updated_at, used only when no activity was seen */
  updatedAt: number;
  cwd?: string;
  repo?: string;
  branch?: string;
  /** exec, vscode, cli, subagent, guardian */
  source?: string;
  parentId?: string;
  isSubagent: boolean;
  model?: string;
  effort?: string;
  role?: string;
  /** an agent started it through a relay tool (t3 delegate). not a native codex spawn */
  viaRelay?: boolean;
}

interface Turn {
  sessionId: string;
  startedAt: number;
  model?: string;
  effort?: string;
  durationMs?: number;
  /** the last response record of the turn; carries the turn's duration */
  last?: ResponseRec;
  /** words of agent text that no response record took */
  looseWords: number;
}

interface RawPrompt {
  sessionId: string;
  ts: number;
  text: string;
  attachments: number;
}

interface TokenTotals {
  input: number;
  cached: number;
  output: number;
  reasoning: number;
  cacheWrite: number;
  total: number;
}

function totals(u: any): TokenTotals {
  return {
    input: num(u?.input_tokens),
    cached: num(u?.cached_input_tokens),
    output: num(u?.output_tokens),
    reasoning: num(u?.reasoning_output_tokens),
    cacheWrite: num(u?.cache_write_input_tokens),
    total: num(u?.total_tokens),
  };
}

function minus(a: TokenTotals, b: TokenTotals): TokenTotals {
  return {
    input: a.input - b.input,
    cached: a.cached - b.cached,
    output: a.output - b.output,
    reasoning: a.reasoning - b.reasoning,
    cacheWrite: a.cacheWrite - b.cacheWrite,
    total: a.total - b.total,
  };
}

// ---------------------------------------------------------------------------

export const collect: Collector = async (ctx: CollectContext): Promise<CollectResult> => {
  const root = join(ctx.home, ".codex");
  const result = emptyResult(HARNESS);
  if (!existsSync(root)) return result;

  const statePath = newestVersioned(root, "state");
  const historyPath = newestVersioned(root, "thread_history");
  const rollouts = listRollouts(root);
  if (!statePath && !historyPath && rollouts.length === 0) return result;
  result.found = true;
  const notes = result.notes;
  const t0 = Date.now();

  const sessions = new Map<string, Sess>();
  const sess = (id: string): Sess => {
    let s = sessions.get(id);
    if (!s) {
      s = { id, startedAt: 0, endedAt: 0, updatedAt: 0, isSubagent: false };
      sessions.set(id, s);
    }
    return s;
  };
  const started = (s: Sess, ts: number) => {
    if (ts > 0 && (s.startedAt === 0 || ts < s.startedAt)) s.startedAt = ts;
  };
  const active = (s: Sess, ts: number) => {
    if (ts > s.endedAt) s.endedAt = ts;
    started(s, ts);
  };

  let coverFrom = Infinity;
  let coverTo = 0;
  const cover = (ts: number) => {
    if (ts <= 0) return;
    if (ts < coverFrom) coverFrom = ts;
    if (ts > coverTo) coverTo = ts;
  };

  // segment id -> session id. the typed store files items under the segment id
  const alias = new Map<string, string>();
  for (const f of rollouts) if (f.segmentId) alias.set(f.segmentId, f.sessionId);
  const resolve = (threadId: string): string => alias.get(threadId) ?? threadId;

  // ---- state database: threads, spawn edges, pull requests
  const prs: PrRec[] = [];
  let stateRead = false;
  let stateError = "";
  // codex writes these databases while it runs, and a read can fail for a moment. try again before giving up
  for (let attempt = 0; statePath && !stateRead && attempt < DB_ATTEMPTS; attempt++) {
    if (attempt > 0) await Bun.sleep(DB_RETRY_MS);
    let state: ReturnType<typeof openReadOnly> = null;
    try {
      state = openReadOnly(statePath);
    } catch {
      // still busy: the next attempt opens it again
    }
    if (!state) {
      stateError = "the file could not be opened";
      continue;
    }
    try {
      prs.length = 0;
      for (const r of all(state, "select * from threads")) {
        const s = sess(String(r.id));
        const created = num(r.created_at_ms) || toMs(r.created_at);
        const updated = num(r.updated_at_ms) || toMs(r.updated_at);
        started(s, created);
        s.updatedAt = Math.max(s.updatedAt, updated);
        cover(created);
        cover(updated);
        s.cwd = str(r.cwd) ?? s.cwd;
        s.repo = str(r.git_origin_url) ?? s.repo;
        s.branch = str(r.git_branch) ?? s.branch;
        s.model = str(r.model) ?? s.model;
        s.effort = str(r.reasoning_effort) ?? s.effort;
        s.role = str(r.agent_role) ?? s.role;
        applySource(s, r.source, r.thread_source);
      }
      if (hasTable(state, "thread_spawn_edges")) {
        for (const r of all(state, "select parent_thread_id, child_thread_id from thread_spawn_edges")) {
          const child = sess(String(r.child_thread_id));
          child.isSubagent = true;
          child.parentId = String(r.parent_thread_id);
        }
      }
      if (hasTable(state, "thread_attachments")) {
        const seen = new Set<string>();
        const rows = all(
          state,
          "select thread_id, payload, created_at from thread_attachments where attachment_type='pull_request' order by created_at",
        );
        for (const r of rows) {
          let url: string | undefined;
          try {
            url = str(JSON.parse(r.payload)?.url);
          } catch {
            continue;
          }
          if (!url) continue;
          const key = `${r.thread_id}|${url}`;
          if (seen.has(key)) continue;
          seen.add(key);
          prs.push({ harness: HARNESS, sessionId: resolve(String(r.thread_id)), ts: toMs(r.created_at), url });
        }
      }
      stateRead = true;
    } catch (e) {
      stateError = String(e);
    } finally {
      state.close();
    }
  }
  if (!stateRead) {
    notes.push(
      statePath
        ? `the state database could not be read (${stateError}); sessions come from the rollout files only`
        : "no state database was found; sessions come from the rollout files only",
    );
  }
  ctx.log(`codex: ${sessions.size} threads in the state database, ${rollouts.length} rollout files`);

  // ---- typed items. one function takes an item from either source
  const rawPrompts: RawPrompt[] = [];
  const tools: ToolRec[] = [];
  const seenItems = new Set<string>();
  const itemCounts = { userMessage: 0, repeated: 0 };

  // text that an agent sent to another thread through an mcp tool, by match key
  const sent = new Map<string, { ts: number; sessionId: string }[]>();

  const tool = (sessionId: string, ts: number, name: string, kind: ToolKind, extra: Partial<ToolRec> = {}) => {
    tools.push({ harness: HARNESS, sessionId, ts, name, kind, ...extra });
  };

  /**
   * `d` uses the field names of the typed store (camelCase). forks copy history with the same turn and item ids,
   * so the first copy wins. callers pass the oldest copy first.
   */
  const takeItem = (type: string, threadId: string, turnId: string, itemId: string, ts: number, d: any) => {
    const sid = resolve(threadId);
    const key = `${scopedTurn(sid, turnId)}|${itemId}`;
    if (seenItems.has(key)) {
      itemCounts.repeated++;
      return;
    }
    seenItems.add(key);
    active(sess(sid), ts);
    cover(ts);
    const failed = d?.status === "failed" || d?.status === "declined";
    switch (type) {
      case "userMessage": {
        itemCounts.userMessage++;
        const parts: any[] = Array.isArray(d?.content) ? d.content : [];
        const text = parts
          .filter((p) => p?.type === "text" && typeof p.text === "string")
          .map((p) => p.text)
          .join("\n");
        const attachments = parts.filter((p) => typeof p?.type === "string" && /image/i.test(p.type)).length;
        rawPrompts.push({ sessionId: sid, ts, text, attachments });
        break;
      }
      case "commandExecution":
        tool(sid, ts, "commandExecution", "shell", {
          command: str(d?.command),
          error: failed || (typeof d?.exitCode === "number" && d.exitCode !== 0),
        });
        break;
      case "mcpToolCall":
        tool(sid, ts, str(d?.tool) ?? "mcpToolCall", "mcp", { mcpServer: str(d?.server), error: failed || !!d?.hasError });
        for (const text of sentTexts(d?.args)) {
          const key = matchKey(text);
          if (!key) continue;
          const list = sent.get(key);
          if (list) list.push({ ts, sessionId: sid });
          else sent.set(key, [{ ts, sessionId: sid }]);
        }
        break;
      case "fileChange": {
        const changes: any[] = Array.isArray(d?.changes) ? d.changes : [];
        for (const c of changes) {
          const stat = diffStat(str(c?.kind?.type), typeof c?.diff === "string" ? c.diff : "");
          tool(sid, ts, "fileChange", "edit", {
            filePath: str(c?.path),
            linesAdded: stat.added,
            linesRemoved: stat.removed,
            error: failed,
          });
        }
        break;
      }
      case "webSearch":
        tool(sid, ts, "webSearch", "web");
        break;
      case "imageView":
        tool(sid, ts, "imageView", "read", { filePath: str(d?.path) });
        break;
      case "collabAgentToolCall":
        tool(sid, ts, `collabAgentToolCall:${str(d?.tool) ?? "unknown"}`, "agent", { error: failed });
        break;
      case "subAgentActivity":
        // "completed" is a notice that a child finished, not a call
        if (d?.kind !== "completed") tool(sid, ts, `subAgentActivity:${str(d?.kind) ?? "unknown"}`, "agent");
        break;
      case "dynamicToolCall":
        tool(sid, ts, str(d?.tool) ?? "dynamicToolCall", "other", { error: failed || d?.success === false });
        break;
      case "plan":
        tool(sid, ts, "plan", "plan");
        break;
      case "sleep":
        tool(sid, ts, "sleep", "other");
        break;
      case "imageGeneration":
        tool(sid, ts, "imageGeneration", "other", { error: failed });
        break;
      default:
        break; // reasoning, agentMessage, contextCompaction: not prompts and not tools
    }
  };

  // ---- thread history database: typed items and turns
  interface DbTurn {
    turnId: string;
    threadId: string;
    status: string;
    startedAt: number;
    completedAt: number;
    durationMs?: number;
  }
  const dbTurns: DbTurn[] = [];
  let typedItems = false;
  let historyError = "";
  for (let attempt = 0; historyPath && !typedItems && attempt < DB_ATTEMPTS; attempt++) {
    if (attempt > 0) await Bun.sleep(DB_RETRY_MS);
    let history: ReturnType<typeof openReadOnly> = null;
    try {
      history = openReadOnly(historyPath);
    } catch {
      // still busy: the next attempt opens it again
    }
    if (!history) {
      historyError = "the file could not be opened";
      continue;
    }
    try {
      // pull only the fields the mapping needs: command output and generated images are large
      const rows = history
        .query(
          `select thread_id, turn_id, item_id, item_type, created_at_ms,
             case when item_type in ('userMessage', 'fileChange') then item_json
             else json_object(
               'command', json_extract(item_json, '$.command'),
               'status', json_extract(item_json, '$.status'),
               'exitCode', json_extract(item_json, '$.exitCode'),
               'server', json_extract(item_json, '$.server'),
               'tool', json_extract(item_json, '$.tool'),
               'hasError', json_extract(item_json, '$.error') is not null,
               'success', json_extract(item_json, '$.success'),
               'path', json_extract(item_json, '$.path'),
               'kind', json_extract(item_json, '$.kind'),
               'args', case when item_type = 'mcpToolCall' then json_object(
                 'message', json_extract(item_json, '$.arguments.message'),
                 'task', json_extract(item_json, '$.arguments.task'),
                 'prompt', json_extract(item_json, '$.arguments.prompt'),
                 'threads', json_extract(item_json, '$.arguments.threads')) end
             ) end as j
           from thread_items
           where item_type in ('userMessage', 'commandExecution', 'mcpToolCall', 'fileChange', 'webSearch', 'imageView',
             'collabAgentToolCall', 'subAgentActivity', 'dynamicToolCall', 'plan', 'sleep', 'imageGeneration')
           order by created_at_ms, rollout_ordinal`,
        )
        .iterate() as Iterable<any>;
      let n = 0;
      for (const r of rows) {
        let d: any;
        try {
          d = JSON.parse(r.j);
        } catch {
          continue;
        }
        takeItem(r.item_type, r.thread_id, r.turn_id, r.item_id, num(r.created_at_ms), d);
        n++;
      }
      for (const r of all(
        history,
        "select thread_id, turn_id, status, started_at, completed_at, duration_ms from thread_turns order by coalesce(started_at, completed_at), thread_id",
      )) {
        dbTurns.push({
          turnId: scopedTurn(resolve(String(r.thread_id)), String(r.turn_id)),
          threadId: String(r.thread_id),
          status: String(r.status),
          startedAt: toMs(r.started_at),
          completedAt: toMs(r.completed_at),
          durationMs: typeof r.duration_ms === "number" ? r.duration_ms : undefined,
        });
      }
      typedItems = true;
      ctx.log(`codex: ${n} typed items and ${dbTurns.length} turns from ${basename(historyPath)} (${Date.now() - t0} ms)`);
    } catch (e) {
      historyError = String(e);
      // drop the partial read
      rawPrompts.length = 0;
      tools.length = 0;
      seenItems.clear();
      sent.clear();
      dbTurns.length = 0;
      itemCounts.userMessage = 0;
      itemCounts.repeated = 0;
    } finally {
      history.close();
    }
  }
  if (!typedItems) {
    notes.push(
      historyPath
        ? `the typed history database could not be read (${historyError}); prompts and tools come from the rollout files' item_completed events`
        : "no typed history database was found; prompts and tools come from the rollout files' item_completed events",
    );
  }

  // ---- rollouts: session meta, turns, tokens. oldest file first, so an original is read before its forks
  const turns = new Map<string, Turn>();
  const turnOwner = new Map<string, string>();
  const responses: ResponseRec[] = [];
  const interrupts: InterruptRec[] = [];
  const interruptedTurns = new Set<string>();
  const seenResponses = new Set<string>();
  // questions the agent asked the human through request_user_input, by session
  const asked = new Map<string, Set<string>>();
  const tokenStats = { records: 0, snapshots: 0, byDelta: 0, byLast: 0, cacheWrite: 0 };

  const response = (sid: string, turnId: string | undefined, ts: number, model: string | undefined, effort: string | undefined, u: TokenTotals, words: number) => {
    const rec: ResponseRec = {
      harness: HARNESS,
      sessionId: sid,
      ts,
      model,
      effort,
      input: Math.max(0, u.input - u.cached),
      cacheRead: u.cached,
      output: u.output,
      reasoning: u.reasoning,
    };
    if (u.cacheWrite > 0) {
      rec.cacheWrite = u.cacheWrite;
      tokenStats.cacheWrite += u.cacheWrite;
    }
    if (words > 0) rec.textWords = words;
    responses.push(rec);
    const t = turnId ? turns.get(turnId) : undefined;
    if (t) t.last = rec;
    return rec;
  };

  let filesRead = 0;
  for (const file of rollouts) {
    const sid = file.sessionId;
    const s = sess(sid);
    let metaSeen = false;
    let inheritedBelow = -1; // a spawned thread's file starts with a copy of the parent's lines
    let curTurn: string | undefined;
    let curModel: string | undefined;
    let curEffort: string | undefined;
    let prev: TokenTotals | null = null;
    let covered = false; // a token_usage_record already counted the response behind the next snapshot
    let pendingWords = 0;
    let firstStamp: string | undefined;
    let lastStamp: string | undefined;

    const turnOf = (v: unknown): string | undefined => {
      const id = str(v);
      return id ? scopedTurn(sid, id) : undefined;
    };
    const owns = (turnId: string | undefined): boolean => {
      if (!turnId) return true;
      const owner = turnOwner.get(turnId);
      if (owner === undefined) {
        turnOwner.set(turnId, sid);
        return true;
      }
      return owner === sid;
    };
    const turn = (turnId: string): Turn => {
      let t = turns.get(turnId);
      if (!t) {
        t = { sessionId: sid, startedAt: 0, looseWords: 0 };
        turns.set(turnId, t);
      }
      return t;
    };
    const flushWords = () => {
      if (pendingWords > 0 && curTurn && owns(curTurn)) {
        const t = turn(curTurn);
        if (t.last) t.last.textWords = (t.last.textWords ?? 0) + pendingWords;
        else t.looseWords += pendingWords;
      }
      pendingWords = 0;
    };

    try {
      await eachJsonLine(file.path, (row) => {
        const stamp = row?.timestamp;
        if (typeof stamp === "string") {
          if (!firstStamp) firstStamp = stamp;
          lastStamp = stamp;
        }
        const p = row?.payload;
        const type = row?.type;

        if (type === "session_meta") {
          if (metaSeen) return; // a copy of the parent's meta
          metaSeen = true;
          started(s, toMs(p?.timestamp) || toMs(stamp));
          s.cwd = s.cwd ?? str(p?.cwd);
          s.repo = s.repo ?? str(p?.git?.repository_url);
          s.branch = s.branch ?? str(p?.git?.branch);
          s.role = s.role ?? str(p?.agent_role);
          applySource(s, p?.source, p?.thread_source);
          const parent = str(p?.parent_thread_id);
          if (parent && s.source === "subagent") {
            s.isSubagent = true;
            s.parentId = s.parentId ?? parent;
          }
          if (typeof p?.subagent_history_start_ordinal === "number") inheritedBelow = p.subagent_history_start_ordinal;
          return;
        }
        if (!p || typeof p !== "object") return; // 2025 pre-release rollouts have no typed lines
        if (inheritedBelow >= 0 && typeof row.ordinal === "number" && row.ordinal < inheritedBelow) return;

        if (type === "turn_context") {
          const id = turnOf(p.turn_id);
          if (id && id !== curTurn) {
            flushWords();
            curTurn = id;
          }
          curModel = str(p.model) ?? curModel;
          curEffort = str(p.effort) ?? str(p.collaboration_mode?.settings?.reasoning_effort) ?? curEffort;
          if (curTurn && owns(curTurn)) {
            const t = turn(curTurn);
            t.model = curModel;
            t.effort = curEffort;
            if (!t.startedAt) t.startedAt = toMs(stamp);
            s.model = s.model ?? curModel;
            s.effort = s.effort ?? curEffort;
          }
          return;
        }

        if (type === "token_usage_record") {
          const turnId = turnOf(p.turn_id) ?? curTurn;
          covered = true;
          if (!owns(turnId)) return;
          const responseId = str(p.response_id);
          if (responseId) {
            if (seenResponses.has(responseId)) return;
            seenResponses.add(responseId);
          }
          const t = turnId ? turns.get(turnId) : undefined;
          const ts = toMs(stamp);
          response(sid, turnId, ts, str(p.model) ?? t?.model ?? curModel, t?.effort ?? curEffort, totals(p.usage), pendingWords);
          pendingWords = 0;
          tokenStats.records++;
          return;
        }

        if (type === "response_item") {
          // a reply to request_user_input is stored as "question, new line, answer". remember the questions
          if (p.type === "function_call" && typeof p.name === "string" && p.name.startsWith("request_user_input")) {
            try {
              for (const q of JSON.parse(p.arguments)?.questions ?? []) {
                for (const key of ["question", "title"]) {
                  const text = typeof q?.[key] === "string" ? q[key].trim() : "";
                  if (text.length < 12) continue;
                  let set = asked.get(sid);
                  if (!set) asked.set(sid, (set = new Set()));
                  set.add(text);
                }
              }
            } catch {
              // arguments that do not parse carry no question
            }
          }
          return;
        }
        if (type !== "event_msg") return;
        switch (p.type) {
          case "task_started": {
            flushWords();
            curTurn = turnOf(p.turn_id) ?? curTurn;
            if (curTurn && owns(curTurn)) {
              const t = turn(curTurn);
              t.startedAt = toMs(p.started_at) || toMs(stamp);
            }
            break;
          }
          case "token_count": {
            if (!p.info) break; // rate limit update only
            const now = totals(p.info.total_token_usage);
            const last = totals(p.info.last_token_usage);
            const wasCovered = covered;
            covered = false;
            const before = prev;
            prev = now;
            if (wasCovered || !owns(curTurn)) break;
            if (before && now.total === before.total) break; // the same snapshot again
            // the difference from the previous cumulative snapshot is the response. when the counter was
            // reset, inherited from a fork, or shared by two writers, the difference is wrong and the
            // snapshot's own last_token_usage is used
            const delta = before ? minus(now, before) : null;
            const useDelta = delta !== null && delta.total === last.total;
            const u = useDelta ? delta! : last;
            if (u.total <= 0) break;
            if (useDelta) tokenStats.byDelta++;
            else tokenStats.byLast++;
            tokenStats.snapshots++;
            response(sid, curTurn, toMs(stamp), curModel, curEffort, u, pendingWords);
            pendingWords = 0;
            break;
          }
          case "item_completed": {
            const item = p.item;
            if (!item || typeof item.type !== "string") break;
            const turnId = turnOf(p.turn_id) ?? curTurn;
            if (!owns(turnId)) break;
            if (item.type === "AgentMessage") {
              const parts: any[] = Array.isArray(item.content) ? item.content : [];
              for (const part of parts) if (typeof part?.text === "string") pendingWords += countWords(part.text);
            }
            if (!typedItems) {
              const n = fromRolloutItem(item);
              if (n) takeItem(n.type, sid, turnId ?? "", String(item.id ?? `${file.path}:${row.ordinal}`), num(p.started_at_ms) || num(p.completed_at_ms) || toMs(stamp), n.d);
            }
            break;
          }
          case "task_complete": {
            const id = turnOf(p.turn_id) ?? curTurn;
            flushWords();
            if (id && owns(id)) {
              const t = turn(id);
              if (typeof p.duration_ms === "number") t.durationMs = p.duration_ms;
              if (!t.startedAt) t.startedAt = toMs(p.started_at) || toMs(stamp);
            }
            break;
          }
          case "turn_aborted": {
            const id = turnOf(p.turn_id) ?? curTurn;
            flushWords();
            if (!owns(id) || (p.reason && p.reason !== "interrupted")) break;
            const key = id ?? `${sid}|${stamp}`;
            if (interruptedTurns.has(key)) break;
            interruptedTurns.add(key);
            interrupts.push({ harness: HARNESS, sessionId: sid, ts: toMs(stamp) });
            if (id) {
              const t = turn(id);
              if (typeof p.duration_ms === "number" && t.durationMs === undefined) t.durationMs = p.duration_ms;
            }
            break;
          }
          default:
            break;
        }
      });
    } catch (e) {
      notes.push(`one rollout file could not be read and was skipped (${basename(file.path)}: ${String(e)})`);
    }
    flushWords();
    const first = toMs(firstStamp);
    const last = toMs(lastStamp);
    cover(first);
    cover(last);
    started(s, first);
    active(s, last);
    if (++filesRead % 500 === 0) ctx.log(`codex: read ${filesRead}/${rollouts.length} rollout files (${Date.now() - t0} ms)`);
  }
  ctx.log(`codex: rollouts done, ${responses.length} responses (${Date.now() - t0} ms)`);

  // ---- turns: durations and interrupts from the typed store, then one record for a turn that has no token data
  for (const r of dbTurns) {
    const owner = turnOwner.get(r.turnId);
    const sid = owner ?? resolve(r.threadId);
    let t = turns.get(r.turnId);
    if (!t) {
      t = { sessionId: sid, startedAt: 0, looseWords: 0 };
      turns.set(r.turnId, t);
      turnOwner.set(r.turnId, sid);
    } else if (owner === undefined) {
      continue; // a fork's copy of a turn that is already known
    }
    if (resolve(r.threadId) !== t.sessionId) continue; // a fork's copy
    if (r.durationMs !== undefined) t.durationMs = r.durationMs; // the typed store wins over task_complete
    if (!t.startedAt) t.startedAt = r.startedAt || (r.completedAt && r.durationMs ? r.completedAt - r.durationMs : r.completedAt);
    if (r.status === "interrupted" && !interruptedTurns.has(r.turnId)) {
      interruptedTurns.add(r.turnId);
      interrupts.push({ harness: HARNESS, sessionId: t.sessionId, ts: r.completedAt || t.startedAt });
    }
  }
  let turnOnly = 0;
  for (const t of turns.values()) {
    if (t.last) {
      if (t.durationMs !== undefined) t.last.durationMs = t.durationMs;
      continue;
    }
    if (!t.startedAt || (t.durationMs === undefined && t.looseWords === 0)) continue;
    const s = sessions.get(t.sessionId);
    const rec: ResponseRec = { harness: HARNESS, sessionId: t.sessionId, ts: t.startedAt, model: t.model ?? s?.model, effort: t.effort ?? s?.effort };
    if (t.durationMs !== undefined) rec.durationMs = t.durationMs;
    if (t.looseWords > 0) rec.textWords = t.looseWords;
    responses.push(rec);
    turnOnly++;
  }

  // ---- prompts
  rawPrompts.sort((a, b) => a.ts - b.ts);
  const prompts: PromptRec[] = [];
  const dropped = new Map<string, number>();
  const drop = (why: string) => dropped.set(why, (dropped.get(why) ?? 0) + 1);
  const firstSeen = new Set<string>();
  const agentStarted = new Set<string>();
  const agentParent = new Map<string, string>();
  let answered = 0;
  // the sender when another thread's agent sent this exact text shortly before
  const sender = (p: RawPrompt): string | undefined => {
    const key = matchKey(p.text);
    const list = key ? sent.get(key) : undefined;
    if (!list) return undefined;
    const window = key.length < 40 ? SHORT_RELAY_MS : LONG_RELAY_MS;
    for (const m of list) {
      if (m.sessionId !== p.sessionId && p.ts >= m.ts - RELAY_SKEW_MS && p.ts - m.ts <= window) return m.sessionId;
    }
    return undefined;
  };
  for (const p of rawPrompts) {
    const s = sess(p.sessionId);
    const isFirst = !firstSeen.has(p.sessionId);
    firstSeen.add(p.sessionId);
    const from = sender(p);
    if (isFirst && !s.isSubagent && (from !== undefined || isAgentBrief(p.text))) {
      agentStarted.add(p.sessionId);
      if (from !== undefined) agentParent.set(p.sessionId, from);
    }
    const inRange = p.ts >= ctx.from && p.ts < ctx.to;
    if (from !== undefined && s.source !== "exec") {
      if (inRange) drop("sent by another thread's agent (text matches its tool call)");
      continue;
    }
    if (s.source === "exec") {
      if (inRange) drop("codex exec run (started by a program)");
      continue;
    }
    if (s.source === "subagent" || s.source === "guardian") {
      if (inRange) drop("message inside a spawned agent thread");
      continue;
    }
    const why: { why?: string } = {};
    const answer = stripQuestions(p.text, asked.get(p.sessionId));
    if (answer !== p.text) answered++;
    const clean = cleanPrompt(answer, why);
    if (!clean) {
      if (inRange) drop(why.why ?? "harness content");
      continue;
    }
    const attachments = p.attachments + clean.files;
    if (!clean.text && attachments === 0) {
      if (inRange) drop("empty after the wrappers were removed");
      continue;
    }
    if (!inRange) continue;
    const rec: PromptRec = { harness: HARNESS, sessionId: p.sessionId, ts: p.ts, text: clean.text };
    if (attachments > 0) rec.attachments = attachments;
    prompts.push(rec);
  }
  for (const id of agentStarted) {
    const s = sess(id);
    s.isSubagent = true;
    s.viaRelay = true;
    s.parentId = s.parentId ?? agentParent.get(id);
  }

  // ---- sessions and spawns
  const inWindow = (ts: number) => ts >= ctx.from && ts < ctx.to;
  const spawns: SpawnRec[] = [];
  const sessionRecs: SessionRec[] = [];
  let execSessions = 0;
  for (const s of sessions.values()) {
    if (s.endedAt === 0) s.endedAt = Math.max(s.updatedAt, s.startedAt);
    if (s.startedAt === 0) s.startedAt = s.endedAt;
    if (s.startedAt === 0) continue; // an id that only a spawn edge names
    if (s.endedAt < s.startedAt) s.endedAt = s.startedAt;

    // native spawns only. a t3 delegate is t3's orchestration and belongs to the t3 collector
    if (s.isSubagent && s.parentId && !s.viaRelay && inWindow(s.startedAt)) {
      const parent = sessions.get(s.parentId);
      spawns.push({
        harness: HARNESS,
        sessionId: s.parentId,
        ts: s.startedAt,
        parentModel: parent?.model,
        childModel: s.model,
        childType: s.role,
        childSessionId: s.id,
      });
    }
    // a session belongs to the window when any of its activity does
    if (s.endedAt < ctx.from || s.startedAt >= ctx.to) continue;
    if (s.source === "exec") execSessions++;
    const rec: SessionRec = { harness: HARNESS, id: s.id, startedAt: s.startedAt, endedAt: s.endedAt };
    if (s.cwd) rec.cwd = s.cwd;
    if (s.repo) rec.repo = s.repo;
    if (s.branch) rec.gitBranch = s.branch;
    if (s.isSubagent) rec.isSubagent = true;
    if (s.parentId) rec.parentId = s.parentId;
    sessionRecs.push(rec);
  }

  // interrupts in a thread that a program or an agent runs are not the human stopping the agent
  const humanInterrupts = interrupts.filter((i) => {
    const s = sessions.get(i.sessionId);
    return !(s && (s.source === "exec" || s.isSubagent));
  });

  result.sessions = sessionRecs.sort((a, b) => a.startedAt - b.startedAt);
  result.prompts = prompts;
  result.responses = responses.filter((r) => inWindow(r.ts)).sort((a, b) => a.ts - b.ts);
  result.tools = tools.filter((t) => inWindow(t.ts));
  result.spawns = spawns.sort((a, b) => a.ts - b.ts);
  result.interrupts = humanInterrupts.filter((i) => inWindow(i.ts)).sort((a, b) => a.ts - b.ts);
  result.prs = prs.filter((p) => inWindow(p.ts));
  if (coverTo > 0) result.coverage = { from: coverFrom, to: coverTo };

  // ---- notes
  const droppedTotal = [...dropped.values()].reduce((a, b) => a + b, 0);
  const droppedList = [...dropped.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([why, n]) => `${why}: ${n}`)
    .join("; ");
  notes.push(
    `prompts: the store holds ${itemCounts.userMessage} distinct user messages for all years (${itemCounts.repeated} more items were copies made by forks and were counted once). ` +
      `${prompts.length} in the window are kept as typed by the human; ${droppedTotal} in the window are dropped (${droppedList || "none"}).`,
  );
  notes.push(
    `prompts: wrappers are removed and the human's words kept for in-app browser context, ide context, 'files mentioned by the user' and saved attachments (each file counts as an attachment) and host app instruction blocks. ` +
      `${answered} replies for all years began with a question the agent asked through request_user_input; the question is removed and the answer kept. ` +
      "t3 code delegates are found by the text of the brief, because the codex store does not mark them; the t3 crosswalk is the better source.",
  );
  notes.push(
    `tokens: ${tokenStats.records} responses come from token_usage_record rows (one per api response, deduped by response id). ` +
      `${tokenStats.snapshots} older responses come from token_count snapshots: ${tokenStats.byDelta} as the difference between two cumulative snapshots, ` +
      `${tokenStats.byLast} from the snapshot's own last_token_usage, where the counter was reset, inherited from a fork or shared. cumulative snapshots are never summed. counts are for all years.`,
  );
  notes.push(
    "tokens: input is uncached input (input_tokens minus cached_input_tokens), cacheRead is cached_input_tokens, output is output_tokens, and reasoning is a part of output, not an addition. " +
      "input + cacheRead + output equals the store's total_tokens. a fork starts its cumulative counter at the parent's total, so a sum of last snapshots counts the parent twice; this collector does not. " +
      "compaction calls before token_usage_record existed are not in the cumulative counter and are not counted.",
  );
  if (tokenStats.cacheWrite === 0) notes.push("tokens: the store has a cache write field but it is always zero, so cacheWrite is not set.");
  notes.push(
    `responses: durationMs is the wall time of the whole turn and sits on the last response of the turn only. ${turnOnly} turns for all years have no token data and give one record with duration or text only. ` +
      "textWords counts agent messages (commentary and final answers), attached to the response that follows them.",
  );
  notes.push(
    `sessions: one per thread id; a thread that overlaps the window is included, also when it started earlier. ${execSessions} sessions in the window are 'codex exec' runs that a program started (they are not marked as subagents). ` +
      `${agentStarted.size} threads for all years are marked isSubagent because their first message is an agent's brief or matches the text of another thread's tool call (t3 delegates); ${agentParent.size} of them have that thread as parentId. they give no spawn records.`,
  );
  notes.push(
    "tools: one record per changed file for fileChange, with lines counted from the stored diff. subAgentActivity 'completed' items are notices and are skipped. " +
      "function calls that the typed store does not keep as items (update_plan, request_user_input, write_stdin, list_agents) are not counted.",
  );
  notes.push(
    `interrupts: turns with status 'interrupted' and turn_aborted events, one per turn, without the ${interrupts.length - humanInterrupts.length} (all years) in 'codex exec' and subagent threads. ` +
      "prs: pull request links come from thread_attachments in the state database.",
  );
  ctx.log(`codex: done in ${Date.now() - t0} ms`);
  return result;
};

/** threads.source is 'exec', 'vscode', 'cli' or a json object for a spawned thread */
function applySource(s: Sess, source: unknown, threadSource: unknown): void {
  let value: any = source;
  if (typeof value === "string" && value.startsWith("{")) {
    try {
      value = JSON.parse(value);
    } catch {
      // keep the string
    }
  }
  if (value && typeof value === "object") {
    const sub = value.subagent;
    if (sub?.thread_spawn) {
      s.source = "subagent";
      s.isSubagent = true;
      s.parentId = s.parentId ?? str(sub.thread_spawn.parent_thread_id);
      s.role = s.role ?? str(sub.thread_spawn.agent_role);
    } else if (sub) {
      s.source = "guardian";
      s.isSubagent = true;
    }
  } else if (typeof value === "string" && !s.source) {
    s.source = value;
  }
  if (threadSource === "subagent" || threadSource === "agent_created_thread" || threadSource === "guardian_review") s.isSubagent = true;
}

/** map an item_completed item from a rollout (PascalCase type, snake_case fields) to the typed store's shape */
function fromRolloutItem(item: any): { type: string; d: any } | null {
  switch (item.type) {
    case "UserMessage":
      return { type: "userMessage", d: { content: item.content } };
    case "CommandExecution":
      return {
        type: "commandExecution",
        d: { command: Array.isArray(item.command) ? item.command.join(" ") : item.command, status: item.status, exitCode: item.exit_code },
      };
    case "McpToolCall":
      return { type: "mcpToolCall", d: { server: item.server, tool: item.tool, status: item.status, hasError: !!item.error, args: item.arguments } };
    case "FileChange": {
      const changes = Object.entries(item.changes ?? {}).map(([path, c]: [string, any]) => ({
        path,
        kind: { type: c?.type },
        diff: typeof c?.unified_diff === "string" ? c.unified_diff : typeof c?.content === "string" ? c.content : "",
      }));
      return { type: "fileChange", d: { changes, status: item.status } };
    }
    case "WebSearch":
      return { type: "webSearch", d: {} };
    case "ImageView":
      return { type: "imageView", d: { path: item.path } };
    case "CollabAgentToolCall":
      return { type: "collabAgentToolCall", d: { tool: item.tool, status: item.status } };
    case "SubAgentActivity":
      return { type: "subAgentActivity", d: { kind: item.kind } };
    case "DynamicToolCall":
      return { type: "dynamicToolCall", d: { tool: item.tool, status: item.status, success: item.success } };
    case "Plan":
      return { type: "plan", d: {} };
    case "Extension":
      if (item.kind === "web.search") return { type: "webSearch", d: {} };
      if (item.kind === "clock.sleep") return { type: "sleep", d: {} };
      if (item.kind === "image_gen.generation") return { type: "imageGeneration", d: { status: item.status } };
      return null;
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// cli: bun run src/collect/codex.ts

if (import.meta.main) {
  const { from, to } = yearWindow(2026);
  const r = await collect({ home: homedir(), from, to, log: (msg) => console.error(msg) });
  const count = (keys: (string | undefined)[]) => {
    const m = new Map<string, number>();
    for (const k of keys) m.set(k ?? "unknown", (m.get(k ?? "unknown") ?? 0) + 1);
    return [...m.entries()].sort((a, b) => b[1] - a[1]);
  };
  const month = (ts: number) => {
    const d = new Date(ts);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
  };
  const tokens = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 };
  for (const x of r.responses) {
    tokens.input += x.input ?? 0;
    tokens.cacheRead += x.cacheRead ?? 0;
    tokens.cacheWrite += x.cacheWrite ?? 0;
    tokens.output += x.output ?? 0;
    tokens.reasoning += x.reasoning ?? 0;
  }
  console.log(JSON.stringify(summarize(r), null, 2));
  console.log(
    JSON.stringify(
      {
        promptsPerMonth: Object.fromEntries(count(r.prompts.map((p) => month(p.ts))).sort((a, b) => (a[0] < b[0] ? -1 : 1))),
        topModels: Object.fromEntries(count(r.responses.map((x) => x.model)).slice(0, 5)),
        tokens: { ...tokens, total: tokens.input + tokens.cacheRead + tokens.output },
        topTools: Object.fromEntries(count(r.tools.map((t) => t.name)).slice(0, 10)),
        spawns: r.spawns.length,
        interrupts: r.interrupts.length,
      },
      null,
      2,
    ),
  );
}
