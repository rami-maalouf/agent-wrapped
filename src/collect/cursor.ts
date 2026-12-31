// cursor: five stores that share one id space. one session is read from one store only.
//   1. editor     <cursor user dir>/globalStorage/state.vscdb
//                 composerHeaders + cursorDiskKV (composerData:<id>, bubbleId:<id>:<bubble>)
//   2. chats      ~/.cursor/chats/<workspace>/<agent-id>/store.db          (cli sessions and their subagents)
//   3. acp        ~/.cursor/acp-sessions/<id>/store.db                     (sessions that another app started)
//   4. sdk        ~/.cursor/projects/<p>/sdk-agent-store/<h>/index.db      (agents, runs, run_events)
//                 + .../agents/agent-<h>/store.db                          (the prompt text of those runs)
//   5. transcripts ~/.cursor/projects/<p>/agent-transcripts/**/<id>.jsonl  (fallback for ids in no other store)
// priority: editor, then store.db and the sdk index, then transcripts.
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  emptyResult,
  type Collector,
  type CollectResult,
  type ToolKind,
  type ToolRec,
} from "../types.ts";
import { countWords, eachJsonLine, isBusy, openReadOnly, summarize, toMs, walk, yearWindow } from "./util.ts";

const HARNESS = "cursor" as const;

// tool names with case, "_" and "-" removed, so that read_file_v2, ReadFile and read share one table
const KINDS: Record<string, ToolKind> = {
  runterminalcommandv2: "shell",
  shell: "shell",
  readfilev2: "read",
  readfile: "read",
  read: "read",
  editfilev2: "edit",
  deletefile: "edit",
  strreplace: "edit",
  write: "edit",
  delete: "edit",
  edit: "edit",
  editnotebook: "edit",
  ripgreprawsearch: "search",
  globfilesearch: "search",
  semanticsearchfull: "search",
  semanticsearch: "search",
  grep: "search",
  glob: "search",
  ls: "search",
  webfetch: "web",
  websearch: "web",
  getmcptools: "mcp",
  getdynamictools: "mcp",
  callmcptool: "mcp",
  calldynamictool: "mcp",
  mcp: "mcp",
  taskv2: "agent",
  task: "agent",
  todowrite: "plan",
  updatetodos: "plan",
  createplan: "plan",
  askquestion: "plan",
  switchmode: "plan",
  updatecurrentstep: "plan",
};
// the three stores name the same tool in three ways. one name for each, so that counts add up
const CANON: Record<string, string> = {
  readfilev2: "Read",
  readfile: "Read",
  read: "Read",
  runterminalcommandv2: "Shell",
  shell: "Shell",
  ripgreprawsearch: "Grep",
  grep: "Grep",
  globfilesearch: "Glob",
  glob: "Glob",
  editfilev2: "Edit",
  edit: "Edit",
  deletefile: "Delete",
  webfetch: "WebFetch",
  websearch: "WebSearch",
  todowrite: "TodoWrite",
  updatetodos: "TodoWrite",
  createplan: "CreatePlan",
  askquestion: "AskQuestion",
  switchmode: "SwitchMode",
  readlints: "ReadLints",
  taskv2: "Task",
  task: "Task",
};
// tools that only pass a call on to an mcp server
const DISPATCHERS = new Set(["callmcptool", "calldynamictool", "mcp"]);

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

/** "cursor-grok-4.5-high-fast" -> model "cursor-grok-4.5-fast", effort "high". */
function splitEffort(id: string): { model: string; effort?: string } {
  const m = id.match(/^(.+?)-(?:effort-)?(minimal|low|medium|high|xhigh|max)(-fast)?$/);
  return m ? { model: m[1]! + (m[3] ?? ""), effort: m[2] } : { model: id };
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "<timestamp>Friday, Nov 6, 2026, 1:55 AM (UTC-5)</timestamp>" -> unix ms. 0 when there is none. */
function parseStamp(text: string): number {
  const m = text.match(
    /<timestamp>[^<]*?([A-Z][a-z]{2})[a-z]*\.? (\d{1,2}), (\d{4}), (\d{1,2}):(\d{2}) (AM|PM) \(UTC([+-])(\d{1,2})(?::(\d{2}))?\)\s*<\/timestamp>/,
  );
  if (!m) return 0;
  const month = MONTHS.indexOf(m[1]!);
  if (month < 0) return 0;
  const hour = (Number(m[4]) % 12) + (m[6] === "PM" ? 12 : 0);
  const offset = (m[7] === "-" ? -1 : 1) * (Number(m[8]) * 60 + Number(m[9] ?? 0));
  return Date.UTC(Number(m[3]), month, Number(m[2]), hour, Number(m[5])) - offset * 60000;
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
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

type Mapped = {
  name: string;
  kind: ToolKind;
  command?: string;
  mcpServer?: string;
  filePath?: string;
  childType?: string;
  childModel?: string;
  childId?: string;
};

/** map a tool call from any of the cursor stores to the shared tool kinds. */
function mapTool(native: string, args: any): Mapped {
  // a broken call can hold model text in place of a tool name
  if (!/^[\w.:-]{1,80}$/.test(native)) native = "invalid";
  const key = native.toLowerCase().replace(/[_-]/g, "");
  const a = args && typeof args === "object" ? args : {};
  const named = /^mcp[-_]/.test(native);
  const m: Mapped = { name: CANON[key] ?? native, kind: named ? "mcp" : (KINDS[key] ?? "other") };
  if (m.kind === "shell") m.command = str(a.command);
  if (m.kind === "read" || m.kind === "edit") {
    m.filePath = str(a.targetFile) ?? str(a.path) ?? str(a.relativeWorkspacePath) ?? str(a.target_file);
  }
  if (m.kind === "mcp") {
    // the editor stores the call as tools[0], the other stores as flat fields
    const first = Array.isArray(a.tools) ? a.tools[0] : undefined;
    m.mcpServer =
      str(first?.serverName) ??
      str(a.server) ??
      str(a.namespace) ??
      str(a.providerIdentifier) ??
      (native.startsWith("mcp_") ? native.slice(4).split("_")[0] : undefined);
    const tool = str(first?.name) ?? str(a.toolName);
    if (m.mcpServer && tool && (named || DISPATCHERS.has(key))) m.name = `mcp__${m.mcpServer}__${tool}`;
  }
  if (m.kind === "agent") {
    m.childType = str(a.subagentType) ?? str(a.subagent_type);
    m.childModel = str(a.model);
    m.childId = str(a.agentId);
  }
  return m;
}

type StoreMeta = {
  agentId?: string;
  createdAt?: number;
  parent?: string;
  parentCallId?: string;
  subagentType?: string;
};

/** read the meta row of a store.db. it also holds an encryption key, which is never kept. */
function readStoreMeta(db: NonNullable<ReturnType<typeof openReadOnly>>): StoreMeta {
  let raw = "";
  try {
    raw = String((db.query("select value from meta where key = '0'").get() as any)?.value ?? "");
  } catch {
    return {};
  }
  if (/^[0-9a-f]+$/i.test(raw)) raw = Buffer.from(raw, "hex").toString("utf8");
  const m = parse(raw) ?? {};
  return {
    agentId: str(m.agentId),
    createdAt: num(m.createdAt),
    parent: str(m.subagentInfo?.parentAgentId),
    parentCallId: str(m.subagentInfo?.toolCallId),
    subagentType: str(m.subagentInfo?.typeName),
  };
}

type Query = { key: string; requestId?: string; ts: number; raw: string; images: number; sentByAgent: boolean };
type Turn = {
  key: string;
  ts: number;
  model?: string;
  words: number;
  active: boolean;
  calls: { id: string; name: string; args: any }[];
};
type StoreData = {
  meta: StoreMeta;
  queries: Query[];
  turns: Turn[];
  failed: Set<string>;
  lines: Map<string, { added: number; removed: number }>;
};

/**
 * read the messages of a store.db. the blobs table holds json messages, file contents and
 * protobuf state. only json blobs with a role are messages. they have no timestamps: a
 * message gets the time written inside the latest user prompt before it (one minute steps).
 */
function readStore(path: string): StoreData | null {
  const db = openReadOnly(path);
  if (!db) return null;
  const data: StoreData = { meta: {}, queries: [], turns: [], failed: new Set(), lines: new Map() };
  try {
    data.meta = readStoreMeta(db);
    const turnByKey = new Map<string, Turn>();
    const seenCall = new Set<string>();
    let turn: Turn | undefined;
    let lastTs = data.meta.createdAt ?? 0;
    const open = (key: string, ts: number): Turn => {
      let t = turnByKey.get(key);
      if (!t) {
        t = { key, ts, words: 0, active: false, calls: [] };
        turnByKey.set(key, t);
        data.turns.push(t);
      }
      return t;
    };
    // x'7b' is "{": skip the binary blobs without loading them
    const rows = db.query("select id, data from blobs where substr(data, 1, 1) = x'7b' order by rowid");
    for (const row of rows.iterate() as Iterable<any>) {
      const o = parse(Buffer.from(row.data).toString("utf8"));
      if (!o || typeof o.role !== "string") continue;
      const cursor = o.providerOptions?.cursor ?? {};
      const parts: any[] = Array.isArray(o.content) ? o.content : [];

      if (o.role === "user") {
        const text = typeof o.content === "string" ? o.content : parts.map((p) => (typeof p?.text === "string" ? p.text : "")).join("\n");
        // context blocks, summaries and reminders also have the user role
        if (!text.includes("<user_query>") || cursor.isSummary) continue;
        lastTs = parseStamp(text) || lastTs;
        const key: string = str(cursor.requestId) ?? String(row.id);
        if (!turnByKey.has(key)) {
          data.queries.push({
            key,
            requestId: str(cursor.requestId),
            ts: lastTs,
            raw: text,
            images: parts.filter((p) => p?.type === "image" || p?.type === "file").length,
            sentByAgent: cursor.sentByAgent === true,
          });
        }
        turn = open(key, lastTs);
      } else if (o.role === "assistant") {
        turn ??= open("start", lastTs);
        turn.active = true;
        if (typeof o.content === "string") turn.words += countWords(o.content);
        for (const p of parts) {
          turn.model ??= str(p?.providerOptions?.cursor?.modelName);
          if (p?.type === "text" && typeof p.text === "string") turn.words += countWords(p.text);
          if (p?.type === "tool-call" && typeof p.toolCallId === "string" && !seenCall.has(p.toolCallId)) {
            seenCall.add(p.toolCallId);
            turn.calls.push({
              id: p.toolCallId,
              name: String(p.toolName ?? "unknown"),
              args: typeof p.args === "string" ? parse(p.args) : p.args,
            });
          }
        }
      } else if (o.role === "tool") {
        const callId = str(parts[0]?.toolCallId);
        const result = cursor.highLevelToolCallResult;
        if (!callId || !result) continue;
        if (result.isError === true) data.failed.add(callId);
        const ok = result.output?.success;
        if (typeof ok?.linesAdded === "number") data.lines.set(callId, { added: ok.linesAdded, removed: num(ok.linesRemoved) ?? 0 });
      }
    }
  } catch (err) {
    if (isBusy(err)) throw err;
    // a store with a different schema: keep what was read
  } finally {
    db.close();
  }
  return data;
}

export const collect: Collector = async (ctx) => {
  const home = ctx.home;
  const userDirs = [join(home, "Library", "Application Support", "Cursor", "User"), join(home, ".config", "Cursor", "User")];
  const editorDbs = userDirs.filter((d) => existsSync(join(d, "globalStorage", "state.vscdb")));
  const dotCursor = join(home, ".cursor");
  if (!editorDbs.length && !existsSync(dotCursor)) return emptyResult(HARNESS);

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
  // session ids that a store with a higher priority already gave
  const claimed = new Set<string>();
  const skipped = { system: 0, agent: 0, agentSession: 0, empty: 0 };
  const count = {
    composers: 0,
    emptyComposers: 0,
    bubbles: 0,
    chats: 0,
    acp: 0,
    acpEmpty: 0,
    sdkAgents: 0,
    sdkRuns: 0,
    sdkStoreCalls: 0,
    sdkNoPrompt: 0,
    transcripts: 0,
    transcriptsCovered: 0,
    transcriptsRead: 0,
    agentSessions: 0,
  };

  /** classify one stored user message and add it when the human wrote it. */
  const prompt = (sessionId: string, ts: number, raw: string, images: number, agentSession: boolean): Cleaned["by"] => {
    const c = cleanPrompt(raw);
    if (c.by === "system") skipped.system++;
    else if (c.by === "agent") skipped.agent++;
    else if (agentSession) skipped.agentSession++;
    else if (!c.text) skipped.empty++;
    else if (inWin(ts)) {
      const attachments = Math.max(images, c.attachments);
      out.prompts.push({ harness: HARNESS, sessionId, ts, text: c.text, ...(attachments ? { attachments } : {}) });
    }
    return c.by;
  };
  const session = (id: string, start: number, end: number, extra: { cwd?: string; isSubagent?: boolean; parentId?: string }) => {
    see(start);
    see(end);
    if (extra.isSubagent) count.agentSessions++;
    if (!(start > 0 && start < ctx.to && end >= ctx.from)) return;
    out.sessions.push({
      harness: HARNESS,
      id,
      startedAt: start,
      endedAt: Math.max(start, end),
      ...(extra.cwd ? { cwd: extra.cwd } : {}),
      ...(extra.isSubagent ? { isSubagent: true } : {}),
      ...(extra.parentId ? { parentId: extra.parentId } : {}),
    });
  };
  const tool = (sessionId: string, ts: number, m: Mapped, more: Partial<ToolRec> = {}, parentModel?: string, childSessionId?: string) => {
    if (!inWin(ts)) return;
    const rec: ToolRec = { harness: HARNESS, sessionId, ts, name: m.name, kind: m.kind, ...more };
    if (m.command) rec.command = m.command;
    if (m.mcpServer) rec.mcpServer = m.mcpServer;
    if (m.filePath) rec.filePath = m.filePath;
    out.tools.push(rec);
    if (m.kind === "agent") {
      out.spawns.push({
        harness: HARNESS,
        sessionId,
        ts,
        parentModel,
        childModel: m.childModel,
        childType: m.childType,
        childSessionId: childSessionId ?? m.childId,
      });
    }
  };

  // ---- 1. editor ----
  for (const userDir of editorDbs) {
    const db = openReadOnly(join(userDir, "globalStorage", "state.vscdb"));
    if (!db) {
      // the other cursor stores can still be read
      out.problems = ["the history of the editor cannot be read"];
      continue;
    }
    try {
      // an editor with no chat yet, or one from before cursor kept chats in this file
      if (!db.query("select 1 from sqlite_master where name = 'cursorDiskKV'").get()) continue;
      type Header = { start: number; end: number; isSubagent: boolean; type?: string; parent?: string; cwd?: string };
      const headers = new Map<string, Header>();
      const childOf = new Map<string, { id: string; type?: string }>();
      try {
        const rows = db.query("select composerId, createdAt, lastUpdatedAt, isSubagent, subagentTypeName, value from composerHeaders").all() as any[];
        for (const r of rows) {
          const v = parse(r.value) ?? {};
          const sub = v.subagentInfo;
          let cwd = str(v.workspaceIdentifier?.uri?.fsPath);
          const wsId = str(v.workspaceIdentifier?.id);
          if (!cwd && wsId) {
            // a workspace without a path in the header: its folder is in workspaceStorage
            const wsFile = join(userDir, "workspaceStorage", wsId, "workspace.json");
            const folder = existsSync(wsFile) ? str(parse(readFileSync(wsFile, "utf8"))?.folder) : undefined;
            if (folder?.startsWith("file://")) cwd = decodeURIComponent(new URL(folder).pathname);
          }
          headers.set(r.composerId, {
            start: toMs(r.createdAt),
            end: toMs(r.lastUpdatedAt),
            isSubagent: Boolean(r.isSubagent),
            type: str(r.subagentTypeName) ?? str(sub?.subagentTypeName),
            parent: str(sub?.parentComposerId),
            cwd,
          });
          if (sub?.parentComposerId && sub.toolCallId) {
            childOf.set(`${sub.parentComposerId}|${sub.toolCallId}`, { id: r.composerId, type: str(r.subagentTypeName) });
          }
        }
      } catch {
        // an older editor without the composerHeaders table
      }

      // only the fields that are needed. the composer record also holds keys, which are never read
      const composerModel = new Map<string, string>();
      const composers = db
        .query(
          `select substr(key, 14) id, json_extract(v, '$.modelConfig.modelName') model
           from (select key, cast(value as text) v from cursorDiskKV where key >= 'composerData:' and key < 'composerData;')
           where json_valid(v)`,
        )
        .all() as any[];
      for (const c of composers) if (typeof c.model === "string") composerModel.set(c.id, c.model);

      type Bubble = { ts: number; type: number; text: string; turnMs?: number; model?: string; images: number; tool?: string; status?: string; params?: string; callId?: string };
      const byComposer = new Map<string, Bubble[]>();
      const bubbles = db.query(
        `select key,
           json_extract(v, '$.type') type,
           json_extract(v, '$.createdAt') createdAt,
           json_extract(v, '$.text') text,
           json_extract(v, '$.turnDurationMs') turnMs,
           json_extract(v, '$.modelInfo.modelName') model,
           json_array_length(v, '$.images') images,
           json_array_length(v, '$.context.selectedImages') selectedImages,
           json_extract(v, '$.toolFormerData.name') tool,
           json_extract(v, '$.toolFormerData.status') status,
           coalesce(json_extract(v, '$.toolFormerData.params'), json_extract(v, '$.toolFormerData.rawArgs')) params,
           json_extract(v, '$.toolFormerData.toolCallId') callId
         from (select key, cast(value as text) v from cursorDiskKV where key >= 'bubbleId:' and key < 'bubbleId;')
         where json_valid(v)`,
      );
      for (const r of bubbles.iterate() as Iterable<any>) {
        const composerId = String(r.key).split(":")[1];
        if (!composerId) continue;
        count.bubbles++;
        const list = byComposer.get(composerId) ?? [];
        list.push({
          ts: toMs(r.createdAt),
          type: Number(r.type),
          text: typeof r.text === "string" ? r.text : "",
          turnMs: num(r.turnMs),
          model: str(r.model),
          images: Math.max(num(r.images) ?? 0, num(r.selectedImages) ?? 0),
          tool: str(r.tool),
          status: str(r.status),
          params: str(r.params),
          callId: str(r.callId),
        });
        byComposer.set(composerId, list);
      }
      count.emptyComposers += [...new Set([...headers.keys(), ...composerModel.keys()])].filter((id) => !byComposer.has(id)).length;

      for (const [id, list] of byComposer) {
        if (claimed.has(id)) continue;
        claimed.add(id);
        count.composers++;
        const h = headers.get(id);
        const sub = h?.isSubagent ?? false;
        list.sort((a, b) => a.ts - b.ts);
        // a turn is the human's message and every assistant bubble up to the next message
        let turn: { ts: number; model?: string; words: number; durationMs?: number } | undefined;
        let nextModel = composerModel.get(id);
        const flush = () => {
          if (turn && inWin(turn.ts)) {
            const split = turn.model ? splitEffort(turn.model) : undefined;
            out.responses.push({
              harness: HARNESS,
              sessionId: id,
              ts: turn.ts,
              model: split?.model,
              effort: split?.effort,
              durationMs: turn.durationMs,
              textWords: turn.words,
            });
          }
          turn = undefined;
        };
        let lastHuman: Bubble | undefined;
        for (const b of list) {
          see(b.ts);
          if (b.type === 1) {
            // the editor can store one message twice, with the same time and text
            if (lastHuman && lastHuman.ts === b.ts && lastHuman.text === b.text) continue;
            lastHuman = b;
            flush();
            nextModel = b.model ?? composerModel.get(id);
            // in a subagent composer the parent agent wrote this bubble
            prompt(id, b.ts, b.text, b.images, sub);
            continue;
          }
          turn ??= { ts: b.ts, model: nextModel, words: 0 };
          turn.words += countWords(b.text);
          if (b.turnMs) turn.durationMs = Math.max(turn.durationMs ?? 0, b.turnMs);
          if (b.tool) {
            const m = mapTool(b.tool, parse(b.params));
            const child = b.callId ? childOf.get(`${id}|${b.callId}`) : undefined;
            if (child?.type) m.childType ??= child.type;
            const parentModel = turn.model ? splitEffort(turn.model).model : undefined;
            tool(id, b.ts, m, b.status === "error" ? { error: true } : {}, parentModel, child?.id);
          }
        }
        flush();
        const first = list[0]!.ts;
        const last = list[list.length - 1]!.ts;
        session(id, Math.min(h?.start || first, first), Math.max(h?.end ?? 0, last), {
          cwd: h?.cwd,
          isSubagent: sub,
          parentId: h?.parent,
        });
      }
    } finally {
      db.close();
    }
  }
  ctx.log(`cursor editor: ${count.composers} composers with ${count.bubbles} bubbles`);

  // ---- 2 and 3. chats and acp stores ----
  const chatStores = walk(join(dotCursor, "chats"), (p) => p.endsWith("/store.db"));
  const acpStores = walk(join(dotCursor, "acp-sessions"), (p) => p.endsWith("/store.db"));
  count.acpEmpty = walk(join(dotCursor, "acp-sessions"), (p) => p.endsWith("/meta.json")).filter(
    (p) => !existsSync(join(dirname(p), "store.db")),
  ).length;

  // a subagent store names its parent and the tool call that started it
  const storeChild = new Map<string, string>();
  for (const file of chatStores) {
    const db = openReadOnly(file);
    if (!db) continue;
    const meta = readStoreMeta(db);
    db.close();
    if (meta.parent && meta.parentCallId) storeChild.set(`${meta.parent}|${meta.parentCallId}`, meta.agentId ?? basename(dirname(file)));
  }

  /** emit everything of one store.db session: used for chats, acp and sdk stores with no index row. */
  const emitStore = (file: string, data: StoreData) => {
    const id = data.meta.agentId ?? basename(dirname(file));
    if (claimed.has(id)) return;
    claimed.add(id);
    const side = existsSync(join(dirname(file), "meta.json")) ? (parse(readFileSync(join(dirname(file), "meta.json"), "utf8")) ?? {}) : {};
    let agentSession = Boolean(data.meta.parent) || side.isSubagent === true;
    let firstHuman = true;
    for (const q of data.queries) {
      see(q.ts);
      if (q.sentByAgent) {
        // the task text of a subagent that this session started
        skipped.agent++;
        continue;
      }
      const by = prompt(id, q.ts, q.raw, q.images, agentSession);
      // the first message of a session that an agent wrote marks a subagent session
      if (firstHuman && by === "agent") agentSession = true;
      firstHuman = false;
    }
    let last = 0;
    for (const t of data.turns) {
      see(t.ts);
      last = Math.max(last, t.ts);
      if (!t.active) continue;
      const split = t.model ? splitEffort(t.model) : undefined;
      if (inWin(t.ts)) {
        out.responses.push({ harness: HARNESS, sessionId: id, ts: t.ts, model: split?.model, effort: split?.effort, textWords: t.words });
      }
      for (const c of t.calls) {
        const m = mapTool(c.name, c.args);
        const lines = data.lines.get(c.id);
        tool(
          id,
          t.ts,
          m,
          {
            ...(data.failed.has(c.id) ? { error: true } : {}),
            ...(m.kind === "edit" && lines ? { linesAdded: lines.added, linesRemoved: lines.removed } : {}),
          },
          split?.model,
          storeChild.get(`${id}|${c.id}`),
        );
      }
    }
    const start = data.meta.createdAt ?? num(side.createdAtMs) ?? data.turns[0]?.ts ?? 0;
    session(id, start, Math.max(last, num(side.updatedAtMs) ?? 0, start), {
      cwd: str(side.cwd),
      isSubagent: agentSession,
      parentId: data.meta.parent,
    });
  };

  for (const file of chatStores) {
    const data = readStore(file);
    if (!data) continue;
    count.chats++;
    emitStore(file, data);
  }
  for (const file of acpStores) {
    const data = readStore(file);
    if (!data) continue;
    count.acp++;
    emitStore(file, data);
  }
  ctx.log(`cursor stores: ${count.chats} chats, ${count.acp} acp sessions, ${count.acpEmpty} acp folders with no store`);

  // ---- 4. sdk agents ----
  const projects = join(dotCursor, "projects");
  const sdkFiles = walk(projects, (p) => p.includes("/sdk-agent-store/") && (p.endsWith("/index.db") || p.endsWith("/store.db")));
  const sdkStores = new Map<string, { file: string; data: StoreData }>();
  for (const file of sdkFiles.filter((p) => p.endsWith("/store.db"))) {
    const data = readStore(file);
    if (data?.meta.agentId) sdkStores.set(data.meta.agentId, { file, data });
  }
  for (const file of sdkFiles.filter((p) => p.endsWith("/index.db"))) {
    const db = openReadOnly(file);
    if (!db) continue;
    try {
      // metadata_json holds an encryption key and is never selected
      const agents = db.query("select agent_id, workspace_ref, name, created_at, updated_at from agents").all() as any[];
      const runs = db
        .query(
          "select run_id, request_id, agent_id, model, model_params_json, usage_json, created_at, started_at, finished_at, cancelled_at from runs",
        )
        .all() as any[];
      const mine = new Set<string>(agents.map((a) => a.agent_id).filter((id) => !claimed.has(id)));

      // text and tool calls of each run, from the event stream
      const text = new Map<string, string[]>();
      type Call = { agentId: string; runId: string; ts: number; message: any };
      const calls = new Map<string, Call>();
      const events = db.query("select run_id, payload_json, created_at from run_events order by run_id, seq");
      for (const e of events.iterate() as Iterable<any>) {
        const p = parse(e.payload_json);
        const m = p?.message;
        if (!m || !mine.has(p.agentId)) continue;
        if (m.type === "assistant") {
          const list = text.get(e.run_id) ?? [];
          for (const part of Array.isArray(m.message?.content) ? m.message.content : []) {
            if (typeof part?.text === "string") list.push(part.text);
          }
          text.set(e.run_id, list);
        } else if (m.type === "tool_call" && typeof m.call_id === "string") {
          // a call is stored when it starts and again when it ends: keep the first time and the last state
          const known = calls.get(m.call_id);
          calls.set(m.call_id, { agentId: p.agentId, runId: e.run_id, ts: known?.ts ?? toMs(e.created_at), message: m });
        }
      }

      // every read is done. from here on nothing can fail and leave an agent half counted
      for (const a of agents) {
        if (!mine.has(a.agent_id)) continue;
        claimed.add(a.agent_id);
        count.sdkAgents++;
        const name = String(a.name ?? "");
        // t3 code names the agent after the thread. a delegated task thread is a subagent
        const delegated = name.includes("thread:delegated-task:");
        // a thread that an agent made with the t3 mcp server: the agent wrote its first message
        const agentThread = /^T3 Code mcp:/.test(name);
        const store = sdkStores.get(a.agent_id)?.data;
        const runByRequest = new Map<string, any>();
        for (const r of runs) if (r.agent_id === a.agent_id && r.request_id) runByRequest.set(r.request_id, r);
        let agentSession = delegated;
        let first = true;
        for (const q of store?.queries ?? []) {
          const run = q.requestId ? runByRequest.get(q.requestId) : undefined;
          const ts = toMs(run?.created_at) || q.ts;
          see(ts);
          if (q.sentByAgent || (first && agentThread)) {
            skipped.agent++;
            first = false;
            continue;
          }
          const by = prompt(a.agent_id, ts, q.raw, q.images, agentSession);
          if (first && by === "agent") agentSession = true;
          first = false;
        }
        const cwd = str(a.workspace_ref);
        session(a.agent_id, toMs(a.created_at), toMs(a.updated_at), {
          cwd: cwd?.startsWith("file://") ? decodeURIComponent(new URL(cwd).pathname) : cwd,
          isSubagent: agentSession,
        });
      }

      const runModel = new Map<string, string | undefined>();
      for (const r of runs) {
        if (!mine.has(r.agent_id)) continue;
        count.sdkRuns++;
        const start = toMs(r.started_at) || toMs(r.created_at);
        const end = toMs(r.finished_at) || toMs(r.cancelled_at);
        see(start);
        see(end);
        const params: any[] = parse(r.model_params_json) ?? [];
        const param = (ids: string[]) => str(params.find((x) => ids.includes(x?.id))?.value);
        const stored = r.request_id ? sdkStores.get(r.agent_id)?.data.turns.find((t) => t.key === r.request_id) : undefined;
        let model = str(r.model);
        let effort = param(["effort", "reasoning_effort"]);
        if (model && param(["fast"]) === "true") model += "-fast";
        if (!model || model === "default") {
          // the run does not name the model: the stored messages of this request do
          if (stored?.model) {
            const split = splitEffort(stored.model);
            model = split.model;
            effort ??= split.effort;
          }
        }
        runModel.set(r.run_id, model);
        if (!r.request_id || !sdkStores.get(r.agent_id)?.data.queries.some((q) => q.requestId === r.request_id)) count.sdkNoPrompt++;
        if (inWin(start)) {
          const usage = parse(r.usage_json) ?? {};
          // inputTokens is the whole prompt: it includes the cached tokens that were read and written
          const whole = num(usage.inputTokens);
          const fresh = whole === undefined ? undefined : Math.max(0, whole - (num(usage.cacheReadTokens) ?? 0) - (num(usage.cacheWriteTokens) ?? 0));
          out.responses.push({
            harness: HARNESS,
            sessionId: r.agent_id,
            ts: start,
            model,
            effort,
            input: fresh,
            output: num(usage.outputTokens),
            cacheRead: num(usage.cacheReadTokens),
            cacheWrite: num(usage.cacheWriteTokens),
            reasoning: num(usage.reasoningTokens),
            durationMs: end > start ? end - start : undefined,
            textWords: text.has(r.run_id) ? countWords(text.get(r.run_id)!.join("")) : stored?.words,
          });
        }
        const cancelled = toMs(r.cancelled_at);
        if (cancelled && inWin(cancelled)) out.interrupts.push({ harness: HARNESS, sessionId: r.agent_id, ts: cancelled });
      }
      for (const c of calls.values()) {
        see(c.ts);
        const m = mapTool(String(c.message.name ?? "unknown"), c.message.args);
        const result = c.message.result;
        const exit = result?.value?.exitCode;
        const error = result?.status === "error" || (m.kind === "shell" && typeof exit === "number" && exit !== 0);
        tool(c.agentId, c.ts, m, error ? { error: true } : {}, runModel.get(c.runId));
      }
      // newer cursor versions keep no event stream, and older ones keep a part of it. the messages
      // of the same agent hold every call, under the same call id: add the calls that are missing
      const runByRequest = new Map<string, any>(runs.filter((r) => r.request_id).map((r) => [r.request_id, r]));
      for (const id of mine) {
        const store = sdkStores.get(id)?.data;
        for (const t of store?.turns ?? []) {
          const run = runByRequest.get(t.key);
          const ts = (run && (toMs(run.started_at) || toMs(run.created_at))) || t.ts;
          for (const c of t.calls) {
            if (calls.has(c.id)) continue;
            see(ts);
            count.sdkStoreCalls++;
            const m = mapTool(c.name, c.args);
            const lines = m.kind === "edit" ? store!.lines.get(c.id) : undefined;
            tool(
              id,
              ts,
              m,
              {
                ...(store!.failed.has(c.id) ? { error: true } : {}),
                ...(lines ? { linesAdded: lines.added, linesRemoved: lines.removed } : {}),
              },
              (run && runModel.get(run.run_id)) ?? t.model,
            );
          }
        }
      }
    } catch (err) {
      if (isBusy(err)) throw err;
      // an index with a different schema: its agents fall back to the store or the transcript
    } finally {
      db.close();
    }
  }
  // an sdk store with no row in an index
  for (const { file, data } of sdkStores.values()) emitStore(file, data);
  ctx.log(`cursor sdk: ${count.sdkAgents} agents, ${count.sdkRuns} runs`);

  // ---- 5. transcripts: only for sessions that no other store has ----
  const transcripts = walk(projects, (p) => p.includes("/agent-transcripts/") && p.endsWith(".jsonl")).sort();
  count.transcripts = transcripts.length;
  for (const file of transcripts) {
    const id = basename(file, ".jsonl");
    if (claimed.has(id)) {
      count.transcriptsCovered++;
      continue;
    }
    claimed.add(id);
    count.transcriptsRead++;
    const rows: any[] = [];
    await eachJsonLine(file, (row) => rows.push(row));
    const st = statSync(file);
    const start = st.birthtimeMs > 0 ? Math.min(st.birthtimeMs, st.mtimeMs) : st.mtimeMs;
    const end = st.mtimeMs;
    // the rows have no time: spread them in order between the file's creation and last change
    const at = (i: number) => Math.round(rows.length > 1 ? start + ((end - start) * i) / (rows.length - 1) : start);
    const sub = file.includes("/subagents/");
    const parentId = sub ? basename(dirname(dirname(file))) : undefined;
    let turn: { ts: number; words: number } | undefined;
    const flush = () => {
      if (turn && inWin(turn.ts)) out.responses.push({ harness: HARNESS, sessionId: id, ts: turn.ts, textWords: turn.words });
      turn = undefined;
    };
    rows.forEach((row, i) => {
      const ts = at(i);
      const parts: any[] = Array.isArray(row?.message?.content) ? row.message.content : [];
      if (row?.role === "user") {
        flush();
        const text = parts.map((p) => (typeof p?.text === "string" ? p.text : "")).join("\n");
        if (text.trim()) prompt(id, ts, text, 0, sub);
      } else if (row?.role === "assistant") {
        turn ??= { ts, words: 0 };
        for (const p of parts) {
          if (p?.type === "text" && typeof p.text === "string") turn.words += countWords(p.text);
          if (p?.type === "tool_use") tool(id, ts, mapTool(String(p.name ?? "unknown"), p.input));
        }
      }
    });
    flush();
    session(id, start, end, { isSubagent: sub, parentId });
  }
  ctx.log(`cursor transcripts: ${count.transcriptsRead} read, ${count.transcriptsCovered} already in another store`);

  // "default" is a choice in the menu and not the name of a model
  for (const r of out.responses) if (r.model === "default") r.model = undefined;
  if (hi) out.coverage = { from: lo, to: hi };
  out.notes.push(
    `One session is read from one store only, in this order: editor store (${count.composers} composers), store.db files (${count.chats} CLI chats, ${count.acp} ACP sessions), SDK run index (${count.sdkAgents} agents), transcript files (${count.transcriptsRead}). ${count.transcriptsCovered} of ${count.transcripts} transcript files repeat a session from another store and are not read.`,
  );
  out.notes.push(
    "A response is one turn: all the work of the model after one prompt. Other harnesses count one response for each model message, so the Cursor response count is lower for the same work.",
  );
  out.notes.push(
    "Token counts exist only for SDK runs. The editor store has zero in every token field, and the store.db files have no token fields: those token fields are left empty. The SDK input count includes cached tokens, so the cache read and cache write counts are subtracted from it.",
  );
  out.notes.push(
    "Messages in store.db files have no time. A prompt uses the time that is written inside it (one minute steps). The response and the tool calls of that turn use the same time. The session end is the time of the last prompt, or the time in meta.json when it exists.",
  );
  if (count.sdkStoreCalls)
    out.notes.push(
      `${count.sdkStoreCalls} tool calls of SDK runs are not in the run index. They come from the stored messages of the same agent and use the start time of the run.`,
    );
  if (count.transcriptsRead)
    out.notes.push(
      "Transcript rows have no time. The session uses the creation time and the last change time of the file. The rows are spread in order between those two times.",
    );
  out.notes.push(
    "Tool names are different in the editor, the CLI and the SDK. The same tool gets one name (for example read_file_v2 and read become Read).",
  );
  out.notes.push(
    "In store.db files only JSON blobs with a role are read. The binary blobs (protobuf state, file contents) are not decoded.",
  );
  if (count.acpEmpty) out.notes.push(`${count.acpEmpty} ACP session folders hold only a meta.json file with a folder path and no messages. They are skipped.`);
  if (count.emptyComposers) out.notes.push(`${count.emptyComposers} editor composers have no stored messages and are skipped.`);
  out.notes.push(
    `${skipped.system + skipped.agent + skipped.agentSession + skipped.empty} stored user messages are not counted as prompts: ${skipped.system} wrapper messages (delegated task reports, automatic resume, task notifications, buttons), ${skipped.agent} messages that an agent sent, ${skipped.agentSession} messages in sessions that an agent started, ${skipped.empty} with no text.`,
  );
  if (count.agentSessions)
    out.notes.push(`${count.agentSessions} sessions are subagents or were started by an agent. They have isSubagent set.`);
  out.notes.push(
    "A brief that an agent wrote with no marker looks the same as a human prompt in these stores. Use the T3 collector's child threads to remove those prompts.",
  );
  out.notes.push(
    'The model "default" means that Cursor selected the model. When the store does not name that model, the response has no model. A model id with an effort suffix (for example -high) has the suffix moved to the effort field.',
  );
  if (count.sdkNoPrompt) out.notes.push(`${count.sdkNoPrompt} SDK runs have no stored prompt text. They are counted as responses with no prompt.`);
  out.notes.push("Interrupts are known only for SDK runs (cancelled runs). No store has pull request records. Line counts exist only for edits in store.db files.");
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
