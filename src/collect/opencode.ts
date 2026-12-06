// opencode: ~/.local/share/opencode/opencode.db
// session -> message -> part. message.data and part.data are json.
// a session with parent_id is a subagent run that the task tool started.
import { homedir } from "node:os";
import { join } from "node:path";
import {
  emptyResult,
  type Collector,
  type CollectResult,
  type ToolKind,
} from "../types.ts";
import { countWords, openReadOnly, summarize, yearWindow } from "./util.ts";

const HARNESS = "opencode" as const;

// opencode's own tools. any other tool name comes from an mcp server or a plugin
const BUILTIN: Record<string, ToolKind> = {
  bash: "shell",
  read: "read",
  edit: "edit",
  write: "edit",
  multiedit: "edit",
  patch: "edit",
  apply_patch: "edit",
  grep: "search",
  glob: "search",
  list: "search",
  codesearch: "search",
  lsp: "search",
  webfetch: "web",
  websearch: "web",
  task: "agent",
  skill: "skill",
  todowrite: "plan",
  todoread: "plan",
  question: "plan",
  plan_enter: "plan",
  plan_exit: "plan",
  batch: "other",
  invalid: "other",
};

function parse(json: unknown): any {
  if (typeof json !== "string") return {};
  try {
    return JSON.parse(json) ?? {};
  } catch {
    return {};
  }
}

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

export const collect: Collector = async (ctx) => {
  const db = openReadOnly(join(ctx.home, ".local", "share", "opencode", "opencode.db"));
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
      .query("select id, parent_id, directory, time_created, time_updated, cost from session")
      .all() as any[];
    const messages = db
      .query("select id, session_id, time_created, time_updated, data from message order by time_created, id")
      .all() as any[];
    const parts = db
      .query("select id, message_id, session_id, time_created, data from part order by time_created, id")
      .all() as any[];

    const partsByMsg = new Map<string, any[]>();
    for (const p of parts) {
      const list = partsByMsg.get(p.message_id) ?? [];
      list.push({ ...p, data: parse(p.data) });
      partsByMsg.set(p.message_id, list);
    }
    const subagent = new Map<string, string | undefined>();
    for (const s of sessions) subagent.set(s.id, s.parent_id || undefined);

    // a session's time span covers its own row and every message in it
    const span = new Map<string, { start: number; end: number }>();
    for (const s of sessions) span.set(s.id, { start: s.time_created, end: s.time_updated || s.time_created });
    let cost = 0;
    let unknownTools = 0;

    for (const m of messages) {
      const d = parse(m.data);
      const sessionId: string = m.session_id;
      const ts: number = num(d.time?.created) ?? m.time_created;
      const sp = span.get(sessionId) ?? { start: ts, end: ts };
      sp.start = Math.min(sp.start, ts);
      sp.end = Math.max(sp.end, num(d.time?.completed) ?? m.time_updated ?? ts);
      span.set(sessionId, sp);
      see(ts);
      const own = partsByMsg.get(m.id) ?? [];

      if (d.role === "user") {
        // in a subagent session the parent agent wrote the message
        if (subagent.get(sessionId)) continue;
        // synthetic parts are text that opencode added, not the human
        const text = own
          .filter((p) => p.data.type === "text" && !p.data.synthetic && !p.data.ignored)
          .map((p) => String(p.data.text ?? ""))
          .join("\n")
          .trim();
        const attachments = own.filter((p) => p.data.type === "file").length;
        if (text && inWin(ts)) {
          out.prompts.push({ harness: HARNESS, sessionId, ts, text, ...(attachments ? { attachments } : {}) });
        }
      } else if (d.role === "assistant") {
        const model: string | undefined = typeof d.modelID === "string" ? d.modelID : undefined;
        if (typeof d.cost === "number" && inWin(ts)) cost += d.cost;
        if (inWin(ts)) {
          const done = num(d.time?.completed);
          const text = own
            .filter((p) => p.data.type === "text")
            .map((p) => String(p.data.text ?? ""))
            .join("\n");
          out.responses.push({
            harness: HARNESS,
            sessionId,
            ts,
            model,
            input: num(d.tokens?.input),
            output: num(d.tokens?.output),
            cacheRead: num(d.tokens?.cache?.read),
            cacheWrite: num(d.tokens?.cache?.write),
            reasoning: num(d.tokens?.reasoning),
            durationMs: done && done >= ts ? done - ts : undefined,
            textWords: countWords(text),
          });
          // an aborted message is the human stopping the turn
          if (d.error?.name === "MessageAbortedError") out.interrupts.push({ harness: HARNESS, sessionId, ts: done ?? ts });
        }
        for (const p of own) {
          if (p.data.type !== "tool") continue;
          const name = String(p.data.tool ?? "unknown");
          const state = p.data.state ?? {};
          const input = state.input ?? {};
          const tts: number = num(state.time?.start) ?? p.time_created ?? ts;
          see(tts);
          if (!inWin(tts)) continue;
          let kind: ToolKind;
          let server: string | undefined;
          if (name in BUILTIN) kind = BUILTIN[name]!;
          else if (name.includes("_")) {
            // mcp tools are named <server>_<tool>
            kind = "mcp";
            server = name.split("_")[0];
            unknownTools++;
          } else kind = "other";
          const path = input.filePath ?? input.path;
          out.tools.push({
            harness: HARNESS,
            sessionId,
            ts: tts,
            name,
            kind,
            ...(kind === "shell" && typeof input.command === "string" ? { command: input.command } : {}),
            ...(kind === "mcp" ? { mcpServer: server } : {}),
            ...(kind === "skill" && typeof input.name === "string" ? { skill: input.name } : {}),
            ...((kind === "read" || kind === "edit") && typeof path === "string" ? { filePath: path } : {}),
            ...(state.status === "error" ? { error: true } : {}),
          });
          if (kind === "agent") {
            const child = state.metadata?.sessionId;
            out.spawns.push({
              harness: HARNESS,
              sessionId,
              ts: tts,
              parentModel: model,
              childType: typeof input.subagent_type === "string" ? input.subagent_type : undefined,
              childSessionId: typeof child === "string" ? child : undefined,
            });
          }
        }
      }
    }

    for (const s of sessions) {
      const sp = span.get(s.id)!;
      see(sp.start);
      see(sp.end);
      if (!(sp.start < ctx.to && sp.end >= ctx.from)) continue;
      const parent = subagent.get(s.id);
      out.sessions.push({
        harness: HARNESS,
        id: s.id,
        startedAt: sp.start,
        endedAt: sp.end,
        ...(s.directory ? { cwd: s.directory } : {}),
        ...(parent ? { isSubagent: true, parentId: parent } : {}),
      });
    }

    if (hi) out.coverage = { from: lo, to: hi };
    ctx.log(`opencode: ${sessions.length} sessions, ${messages.length} messages, ${parts.length} parts`);
    if (cost > 0) out.notes.push(`The store records a cost of ${cost.toFixed(2)} USD for this window. The contract has no cost field, so it is not returned.`);
    if (unknownTools)
      out.notes.push(`${unknownTools} tool calls had a name that is not an OpenCode tool. They are counted as MCP calls, with the text before the first underscore as the server name.`);
    const tokens = out.responses.reduce((n, r) => n + (r.input ?? 0) + (r.output ?? 0) + (r.cacheRead ?? 0), 0);
    if (out.responses.length && !tokens) out.notes.push("Every stored response has zero tokens (the stored responses ended in an error).");
    out.notes.push(
      "This machine holds one OpenCode session with no tool call. The tool, subagent and interrupt mapping follows the OpenCode schema and was not checked against local data.",
    );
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
