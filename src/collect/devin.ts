// devin cli: ~/.local/share/devin/cli/sessions.db
// sessions + message_nodes. message_nodes.chat_message is json with a message_id.
// the same message_id is stored again when a session is replayed or forked, so
// every record here is counted once per message_id.
import { homedir } from "node:os";
import { join } from "node:path";
import {
  emptyResult,
  type Collector,
  type CollectResult,
  type ToolKind,
  type ToolRec,
} from "../types.ts";
import { countWords, openReadOnly, summarize, toMs, yearWindow } from "./util.ts";

const HARNESS = "devin" as const;

const KINDS: Record<string, ToolKind> = {
  exec: "shell",
  read: "read",
  edit: "edit",
  write: "edit",
  grep: "search",
  find_file_by_name: "search",
  mcp_call_tool: "mcp",
  mcp_list_tools: "mcp",
  skill: "skill",
  todo_write: "plan",
  ask_user_question: "plan",
  webfetch: "web",
  web_search: "web",
};

// blocks that a wrapper (t3 code, the harness) adds around the text the human typed
const INJECTED =
  /<(t3_code_instructions|t3_code_orchestration_instructions|runtime_info|pull_request_linking|system_reminder|system-reminder|ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|timestamp)>[\s\S]*?<\/\1>/g;
// t3 code describes each attachment in a block after the text
const T3_CONTEXT = /<t3_context\b[^>]*>[\s\S]*?<\/t3_context>/g;
const WRAPPERS = ["USER_REQUEST", "user_query", "user_request"];
const ATTACHED = /\[Attached (?:image|file) "[^"]*" is saved at: [^\]]*\]/g;
const IMAGE_REF = /\[Image(?: \d+)?: [^\]]*\]/g;
// t3 code writes this in place of the text when the human sent only a file
const NO_TEXT = /\[User attached one or more files without additional text\.[^\]]*\]/g;
const AGENT_TEXT = [
  /^\[T3 Code: the agent in T3 thread/,
  /^Act as the [\w -]+ sub-agent for this task\./,
  // an agent that coordinates other threads signs its messages like this
  /^(?:Update from|From) the (?:\w+ )?coordinator:/,
];
const SYSTEM_TEXT = [
  /^Delegated task node:/,
  /^Continue where you left off\. Your last turn was cut short/,
  /^\{"jsonrpc"/,
  /^\[Approved\] /,
  /^Execute the selected diff-tab .* action\.$/,
  /^Briefly inform the user about the task result/,
  // a forked thread starts with a copy of the earlier conversation
  /^User: [\s\S]*\nAssistant: /,
];

type Cleaned = { text: string; attachments: number; by: "human" | "agent" | "system" };

/** take the human's own words out of a stored user message and say who wrote it. */
function cleanPrompt(raw: string): Cleaned {
  let text = raw.replace(INJECTED, "").replace(T3_CONTEXT, "");
  for (const tag of WRAPPERS) {
    const m = text.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
    if (m) text = m[1]!;
  }
  text = text.trim();
  if (text.startsWith("Context handoff (")) {
    // a replay of an earlier thread. only the text after the last marker is new
    const mark = "\nUser message:\n";
    const at = text.lastIndexOf(mark);
    if (at < 0) return { text: "", attachments: 0, by: "system" };
    text = text.slice(at + mark.length).trim();
    // t3 code sends this text by itself when it moves a thread to another provider
    if (text === "Continue where you left off.") return { text: "", attachments: 0, by: "system" };
  }
  const attachments = Math.max(text.match(ATTACHED)?.length ?? 0, text.match(IMAGE_REF)?.length ?? 0);
  text = text.replace(ATTACHED, "").replace(IMAGE_REF, "").replace(NO_TEXT, "").trim();
  if (AGENT_TEXT.some((re) => re.test(text))) return { text, attachments, by: "agent" };
  if (SYSTEM_TEXT.some((re) => re.test(text))) return { text, attachments, by: "system" };
  return { text, attachments, by: "human" };
}

/** "claude-opus-5-5-high" -> model "claude-opus-5-5", effort "high". */
function splitEffort(id: string): { model: string; effort?: string } {
  const m = id.match(/^(.+?)-(?:effort-)?(minimal|low|medium|high|xhigh|max)(-fast)?$/);
  return m ? { model: m[1]! + (m[3] ?? ""), effort: m[2] } : { model: id };
}

function parse(json: unknown): any {
  if (typeof json !== "string") return null;
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
}

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const max = (a: number | undefined, b: number | undefined) => (a === undefined ? b : b === undefined ? a : Math.max(a, b));

export const collect: Collector = async (ctx) => {
  const db = openReadOnly(join(ctx.home, ".local", "share", "devin", "cli", "sessions.db"));
  if (!db) return emptyResult(HARNESS);

  const out: CollectResult = { ...emptyResult(HARNESS), found: true };
  const inWin = (ts: number) => ts >= ctx.from && ts < ctx.to;
  let lo = Infinity;
  let hi = 0;
  const see = (ts: number) => {
    if (ts > 0) {
      lo = Math.min(lo, ts);
      hi = Math.max(hi, ts);
    }
  };

  try {
    const sessions = db
      .query("select id, working_directory, created_at, last_activity_at from sessions")
      .all() as any[];
    const span = new Map<string, { start: number; end: number }>();
    for (const s of sessions) {
      const start = toMs(s.created_at);
      span.set(s.id, { start, end: Math.max(start, toMs(s.last_activity_at)) });
    }

    // pass 1: one entry per message id. a later copy only adds what the first one lacks
    type User = { sessionId: string; ts: number; content: string; images: number; isInput: boolean };
    type Asst = {
      sessionId: string;
      ts: number;
      content: string;
      model?: string;
      input?: number;
      output?: number;
      cacheRead?: number;
      cacheWrite?: number;
      durationMs?: number;
      calls: any[];
    };
    const users = new Map<string, User>();
    const assts = new Map<string, Asst>();
    const failed = new Set<string>();
    const fileOps = new Map<string, { path?: string; added: number; removed: number }>();
    let rows = 0;

    const stmt = db.query("select session_id, chat_message, created_at from message_nodes order by row_id");
    for (const row of stmt.iterate() as Iterable<any>) {
      rows++;
      const m = parse(row.chat_message);
      if (!m || typeof m.message_id !== "string") continue;
      const meta = m.metadata ?? {};
      // the node's own created_at changes when a session is replayed: prefer the message's time
      const ts = toMs(meta.created_at) || toMs(row.created_at);
      see(ts);
      const sp = span.get(row.session_id);
      if (sp && ts) {
        sp.start = Math.min(sp.start, ts);
        sp.end = Math.max(sp.end, ts);
      }
      const content = typeof m.content === "string" ? m.content : "";

      if (m.role === "user") {
        const u = users.get(m.message_id);
        if (u) u.isInput ||= meta.is_user_input === true;
        else
          users.set(m.message_id, {
            sessionId: row.session_id,
            ts,
            content,
            images: Array.isArray(m.images) ? m.images.length : 0,
            isInput: meta.is_user_input === true,
          });
      } else if (m.role === "assistant") {
        const k = meta.metrics ?? {};
        const a: Asst = assts.get(m.message_id) ?? { sessionId: row.session_id, ts, content, calls: [] };
        a.model ??= typeof meta.generation_model === "string" ? meta.generation_model : undefined;
        // a streamed message is stored several times with growing counts: keep the largest
        a.input = max(a.input, num(k.input_tokens));
        a.output = max(a.output, num(k.output_tokens));
        a.cacheRead = max(a.cacheRead, num(k.cache_read_tokens));
        a.cacheWrite = max(a.cacheWrite, num(k.cache_creation_tokens));
        a.durationMs = max(a.durationMs, num(k.total_time_ms));
        if (content.length > a.content.length) a.content = content;
        if (Array.isArray(m.tool_calls) && m.tool_calls.length > a.calls.length) a.calls = m.tool_calls;
        assts.set(m.message_id, a);
      } else if (m.role === "tool" && typeof m.tool_call_id === "string") {
        const ext = meta.extensions ?? {};
        if (ext["chisel/tool_failure"]) failed.add(m.tool_call_id);
        const ops = ext["chisel/file_operations"];
        if (Array.isArray(ops) && ops.length && !fileOps.has(m.tool_call_id)) {
          const sum = { path: undefined as string | undefined, added: 0, removed: 0 };
          for (const op of ops) {
            sum.path ??= typeof op.file_path === "string" ? op.file_path : undefined;
            sum.added += num(op.lines_added) ?? 0;
            sum.removed += num(op.lines_removed) ?? 0;
          }
          fileOps.set(m.tool_call_id, sum);
        }
      }
    }

    // a session in a claude scratchpad folder was started by an agent, not by the human
    const agentStarted = new Set<string>();
    for (const s of sessions) {
      if (/\/claude-\d+\/.*\/scratchpad(\/|$)/.test(String(s.working_directory ?? ""))) agentStarted.add(s.id);
    }

    // pass 2: prompts
    const skipped = { notInput: 0, system: 0, agent: 0, agentSession: 0, empty: 0 };
    const firstInput = new Set<string>();
    for (const u of [...users.values()].sort((a, b) => a.ts - b.ts)) {
      if (!u.isInput) {
        skipped.notInput++;
        continue;
      }
      const first = !firstInput.has(u.sessionId);
      firstInput.add(u.sessionId);
      const c = cleanPrompt(u.content);
      // the first message of a session that an agent wrote marks a subagent session
      if (first && c.by === "agent") agentStarted.add(u.sessionId);
      if (c.by === "system") skipped.system++;
      else if (c.by === "agent") skipped.agent++;
      else if (agentStarted.has(u.sessionId)) skipped.agentSession++;
      else if (!c.text) skipped.empty++;
      else if (inWin(u.ts)) {
        const attachments = Math.max(u.images, c.attachments);
        out.prompts.push({
          harness: HARNESS,
          sessionId: u.sessionId,
          ts: u.ts,
          text: c.text,
          ...(attachments ? { attachments } : {}),
        });
      }
    }

    // pass 3: responses and tool calls
    const seenCall = new Set<string>();
    let compactor = 0;
    for (const [id, a] of assts) {
      if (!inWin(a.ts)) continue;
      const { model, effort } = a.model ? splitEffort(a.model) : { model: undefined, effort: undefined };
      if (model === "compactor") compactor++;
      out.responses.push({
        harness: HARNESS,
        sessionId: a.sessionId,
        ts: a.ts,
        model,
        effort,
        input: a.input,
        output: a.output,
        cacheRead: a.cacheRead,
        cacheWrite: a.cacheWrite,
        durationMs: a.durationMs,
        textWords: countWords(a.content),
      });
      a.calls.forEach((tc: any, i: number) => {
        const callId: string = typeof tc?.id === "string" ? tc.id : `${id}:${i}`;
        if (seenCall.has(callId)) return;
        seenCall.add(callId);
        const native = String(tc?.name ?? "unknown");
        const args = tc?.arguments && typeof tc.arguments === "object" ? tc.arguments : {};
        const kind: ToolKind = KINDS[native] ?? "other";
        const ops = fileOps.get(callId);
        const rec: ToolRec = { harness: HARNESS, sessionId: a.sessionId, ts: a.ts, name: native, kind };
        if (kind === "shell" && typeof args.command === "string") rec.command = args.command;
        if (kind === "mcp") {
          if (typeof args.server_name === "string") rec.mcpServer = args.server_name;
          // mcp_call_tool is a dispatcher: name the tool that it called
          if (native === "mcp_call_tool" && typeof args.tool_name === "string")
            rec.name = `mcp__${args.server_name ?? "unknown"}__${args.tool_name}`;
        }
        if (kind === "skill" && typeof args.skill === "string") rec.skill = args.skill;
        if (kind === "read" || kind === "edit") {
          const path = typeof args.file_path === "string" ? args.file_path : ops?.path;
          if (path) rec.filePath = path;
        }
        if (kind === "edit" && ops) {
          rec.linesAdded = ops.added;
          rec.linesRemoved = ops.removed;
        }
        if (failed.has(callId)) rec.error = true;
        out.tools.push(rec);
      });
    }

    for (const s of sessions) {
      const sp = span.get(s.id)!;
      see(sp.start);
      see(sp.end);
      if (!(sp.start < ctx.to && sp.end >= ctx.from)) continue;
      out.sessions.push({
        harness: HARNESS,
        id: s.id,
        startedAt: sp.start,
        endedAt: sp.end,
        ...(s.working_directory ? { cwd: s.working_directory } : {}),
        ...(agentStarted.has(s.id) ? { isSubagent: true } : {}),
      });
    }

    if (hi) out.coverage = { from: lo, to: hi };
    ctx.log(
      `devin: ${sessions.length} sessions, ${rows} message rows, ${users.size} user ids, ${assts.size} assistant ids, ${seenCall.size} tool calls in the window`,
    );
    out.notes.push(
      `Messages are counted once per message_id: ${rows} stored rows hold ${users.size + assts.size} different user and assistant messages.`,
    );
    out.notes.push(
      `${skipped.notInput} user-role messages are not human input (summaries, keep-alive messages) and are not counted as prompts.`,
    );
    if (skipped.system || skipped.agent || skipped.agentSession || skipped.empty)
      out.notes.push(
        `${skipped.system + skipped.agent + skipped.agentSession + skipped.empty} messages marked as user input are not counted as prompts: ${skipped.system} wrapper messages (delegated task reports, automatic resume, handoff with no new text), ${skipped.agent} messages that an agent sent, ${skipped.agentSession} messages in sessions that an agent started, ${skipped.empty} with no text.`,
      );
    if (agentStarted.size)
      out.notes.push(
        `${agentStarted.size} sessions were started by an agent (a marked brief or a Claude scratchpad folder). They have isSubagent set and no parent id, because the parent is in a different harness.`,
      );
    out.notes.push(
      "A T3 Code delegate brief with no marker looks the same as a human prompt in this store. Use the T3 collector's child threads to remove those prompts.",
    );
    out.notes.push("Answers to the agent's own questions (ask_user_question) are not counted as prompts.");
    out.notes.push("The store has no subagent runs, no interrupt records and no pull request records.");
    out.notes.push(
      "The model id includes the effort level (for example a -high suffix). The suffix is moved to the effort field.",
    );
    if (compactor)
      out.notes.push(`${compactor} responses have the model "compactor": the harness made them to shorten the context.`);
    out.notes.push("Input tokens do not include cached tokens. The store has no reasoning token count.");
  } finally {
    db.close();
  }
  return out;
};

/** numbers for the cli entry. no prompt text and no paths. */
function stats(r: CollectResult) {
  const top = (m: Map<string, number>, n: number) => Object.fromEntries([...m].sort((a, b) => b[1] - a[1]).slice(0, n));
  const months = new Map<string, number>();
  for (const p of r.prompts) {
    const d = new Date(p.ts);
    const k = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
    months.set(k, (months.get(k) ?? 0) + 1);
  }
  const models = new Map<string, number>();
  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 };
  for (const x of r.responses) {
    models.set(x.model ?? "(not stored)", (models.get(x.model ?? "(not stored)") ?? 0) + 1);
    for (const k of Object.keys(tokens) as (keyof typeof tokens)[]) tokens[k] += x[k] ?? 0;
  }
  const tools = new Map<string, number>();
  for (const t of r.tools) tools.set(t.name, (tools.get(t.name) ?? 0) + 1);
  return {
    promptsPerMonth: Object.fromEntries([...months].sort()),
    topModels: top(models, 10),
    tokenTotals: tokens,
    topTools: top(tools, 10),
  };
}

if (import.meta.main) {
  const result = await collect({ home: homedir(), ...yearWindow(2026), log: (m) => console.error(m) });
  console.log(JSON.stringify(summarize(result)));
  console.log(JSON.stringify(stats(result)));
}
