// gemini cli: ~/.gemini/tmp/<project>/chats/session-*.jsonl
// each file starts with a session header line, then holds message lines and
// `$set` patch lines. replaying them in order gives the session's message list.
// older versions of the cli write session-*.json: one object with the header and all messages.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  emptyResult,
  type Collector,
  type CollectResult,
  type PromptRec,
  type ResponseRec,
  type SessionRec,
  type ToolKind,
  type ToolRec,
} from "../types.ts";
import { append, countWords, eachJsonLine, summarize, toMs, walk, yearWindow } from "./util.ts";

const HARNESS = "gemini-cli" as const;

/** text of a message: a string, or a list of parts with a text field. */
function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((p) => (typeof p === "string" ? p : typeof p?.text === "string" ? p.text : "")).join("\n");
}

/** count the parts that carry a file or an image. */
function attachmentsOf(content: unknown): number {
  if (!Array.isArray(content)) return 0;
  return content.filter((p) => p && (p.inlineData || p.fileData)).length;
}

function toolKind(name: string): ToolKind {
  if (name.startsWith("mcp_") || name.includes("__")) return "mcp";
  if (name === "run_shell_command") return "shell";
  if (name === "read_file" || name === "read_many_files") return "read";
  if (name === "write_file" || name === "replace" || name === "edit") return "edit";
  if (name === "glob" || name === "search_file_content" || name === "grep" || name === "list_directory") return "search";
  if (name === "web_fetch" || name === "google_web_search") return "web";
  if (name === "activate_skill") return "skill";
  if (name === "write_todos" || name === "save_memory" || name === "ask_user") return "plan";
  if (name === "task" || name.endsWith("_agent")) return "agent";
  return "other";
}

/** the server part of an mcp tool name: mcp_<server>_<tool> or <server>__<tool>. */
function mcpServer(name: string): string | undefined {
  if (name.includes("__")) return name.replace(/^mcp__?/, "").split("__")[0];
  const m = name.match(/^mcp_([^_]+)_/);
  return m ? m[1] : undefined;
}

export const collect: Collector = async (ctx) => {
  const root = join(ctx.home, ".gemini", "tmp");
  const files = walk(root, (p) => /\/chats\/session-[^/]*\.jsonl?$/.test(p));
  if (!files.length) return emptyResult(HARNESS);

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
  // a resumed session copies earlier messages: count each message id once in the whole store
  const seenMsg = new Set<string>();
  let injected = 0;
  let replayed = 0;

  for (const file of files.sort()) {
    let header: any = {};
    let messages: any[] = [];
    const read = (row: any) => {
      if (row.$set) {
        // a patch: every key replaces the value in the session state
        if (Array.isArray(row.$set.messages)) messages = [...row.$set.messages];
        header = { ...header, ...row.$set, messages: undefined };
      } else if (row.sessionId) {
        header = { ...header, ...row };
        if (Array.isArray(row.messages)) messages = [...row.messages];
      } else if (row.id && row.type) {
        messages.push(row);
      }
    };
    if (file.endsWith(".jsonl")) await eachJsonLine(file, read);
    else {
      try {
        read(JSON.parse(readFileSync(file, "utf8")) ?? {});
      } catch {
        // a file that the cli did not finish writing
        continue;
      }
    }
    if (!header.sessionId) continue;

    // the last record for a message id wins
    const byId = new Map<string, any>();
    for (const m of messages) if (m?.id) byId.set(m.id, m);

    const sessionId: string = header.sessionId;
    let start = toMs(header.startTime);
    let end = toMs(header.lastUpdated) || start;
    const prompts: PromptRec[] = [];
    const responses: ResponseRec[] = [];
    const tools: ToolRec[] = [];

    for (const m of byId.values()) {
      const ts = toMs(m.timestamp);
      if (ts) {
        start = start ? Math.min(start, ts) : ts;
        end = Math.max(end, ts);
      }
      if (seenMsg.has(m.id)) {
        replayed++;
        continue;
      }
      seenMsg.add(m.id);
      if (m.type === "user") {
        const text = textOf(m.content).trim();
        // the cli sends its own context block as the first user message
        if (!text || text.startsWith("<session_context>")) {
          injected++;
          continue;
        }
        const attachments = attachmentsOf(m.content);
        prompts.push({ harness: HARNESS, sessionId, ts, text, ...(attachments ? { attachments } : {}) });
      } else if (m.type === "gemini") {
        // written from the gemini cli message record, not from real history:
        // tokens.input is the whole prompt and tokens.cached is the cached part of it
        const tk = m.tokens ?? {};
        const cached = typeof tk.cached === "number" ? tk.cached : undefined;
        responses.push({
          harness: HARNESS,
          sessionId,
          ts,
          model: typeof m.model === "string" ? m.model : undefined,
          input: typeof tk.input === "number" ? Math.max(0, tk.input - (cached ?? 0)) : undefined,
          output: typeof tk.output === "number" ? tk.output : undefined,
          cacheRead: cached,
          reasoning: typeof tk.thoughts === "number" ? tk.thoughts : undefined,
          textWords: countWords(textOf(m.content)),
        });
        for (const tc of Array.isArray(m.toolCalls) ? m.toolCalls : []) {
          const name = String(tc.name ?? "unknown");
          const kind = toolKind(name);
          const args = tc.args ?? {};
          const path = args.file_path ?? args.absolute_path ?? args.path;
          tools.push({
            harness: HARNESS,
            sessionId,
            ts: toMs(tc.timestamp) || ts,
            name,
            kind,
            ...(kind === "shell" && typeof args.command === "string" ? { command: args.command } : {}),
            ...(kind === "mcp" ? { mcpServer: mcpServer(name) } : {}),
            ...((kind === "read" || kind === "edit") && typeof path === "string" ? { filePath: path } : {}),
            ...(tc.status === "error" ? { error: true } : {}),
          });
        }
      }
      // info, error and warning messages are cli output, not prompts or responses
    }

    see(start);
    see(end);
    if (start < ctx.to && end >= ctx.from) {
      const session: SessionRec = { harness: HARNESS, id: sessionId, startedAt: start, endedAt: end };
      const rootFile = join(dirname(dirname(file)), ".project_root");
      if (existsSync(rootFile)) {
        const cwd = readFileSync(rootFile, "utf8").trim();
        if (cwd) session.cwd = cwd;
      }
      out.sessions.push(session);
    }
    append(out.prompts, prompts.filter((p) => inWin(p.ts)));
    append(out.responses, responses.filter((r) => inWin(r.ts)));
    append(out.tools, tools.filter((t) => inWin(t.ts)));
  }

  if (hi) out.coverage = { from: lo, to: hi };
  const projects = existsSync(root) ? readdirSync(root).length : 0;
  ctx.log(`gemini-cli: ${files.length} session files in ${projects} project folders`);
  if (injected) out.notes.push(`${injected} user-role messages were the cli's own session context and are not counted as prompts.`);
  if (replayed) out.notes.push(`${replayed} messages repeated an earlier message id and are counted once.`);
  if (!out.responses.length)
    out.notes.push("The store holds no model response for this window, so there is no model, token or tool data.");
  out.notes.push(
    "The mapping of model responses (model, tokens, tool calls) follows the Gemini CLI record format. It was not checked against real history when this tool was written.",
  );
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
