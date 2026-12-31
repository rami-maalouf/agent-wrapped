// antigravity: two roots with the same layout
//   ~/.gemini/antigravity-cli
//   ~/.t3/userdata/providers/antigravity/<instance>/antigravity-acp
// each conversation has decoded trace logs in
//   <root>/brain/<conversation-id>/.system_generated/logs/transcript_full.jsonl
// one line is one step. <root>/conversation_summaries.db gives the workspace.
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  emptyResult,
  type Collector,
  type CollectResult,
  type ToolKind,
  type ToolRec,
} from "../types.ts";
import { countWords, eachJsonLine, isBusy, openReadOnly, summarize, toMs, yearWindow } from "./util.ts";

const HARNESS = "antigravity" as const;

const KINDS: Record<string, ToolKind> = {
  run_command: "shell",
  view_file: "read",
  read_file: "read",
  client_view_file: "read",
  write_to_file: "edit",
  write_file: "edit",
  edit_file: "edit",
  replace_file_content: "edit",
  multi_replace_file_content: "edit",
  client_edit_file: "edit",
  client_create_file: "edit",
  list_dir: "search",
  grep_search: "search",
  find_by_name: "search",
  codebase_search: "search",
  read_url_content: "web",
  search_web: "web",
  call_mcp_tool: "mcp",
  ask_question: "plan",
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

/** "gemini-4-hydrogen-high" -> model "gemini-4-hydrogen", effort "high". */
function splitEffort(id: string): { model: string; effort?: string } {
  const m = id.match(/^(.+?)-(?:effort-)?(minimal|low|medium|high|xhigh|max)(-fast)?$/);
  return m ? { model: m[1]! + (m[3] ?? ""), effort: m[2] } : { model: id };
}

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

/** the two kinds of root folder that exist on this machine. */
function findRoots(home: string): string[] {
  const roots = [join(home, ".gemini", "antigravity-cli")];
  const t3 = join(home, ".t3", "userdata", "providers", "antigravity");
  if (existsSync(t3)) {
    for (const name of readdirSync(t3).sort()) roots.push(join(t3, name, "antigravity-acp"));
  }
  return roots.filter((r) => existsSync(join(r, "brain")));
}

type Summary = { cwd?: string; parent?: string };

/** workspace and parent of each conversation, from conversation_summaries.db. */
function readSummaries(root: string): Map<string, Summary> {
  const out = new Map<string, Summary>();
  const db = openReadOnly(join(root, "conversation_summaries.db"));
  if (!db) return out;
  try {
    const rows = db
      .query("select conversation_id, workspace_uris, parent_conversation_id from conversation_summaries")
      .all() as any[];
    for (const r of rows) {
      let cwd: string | undefined;
      try {
        const uris = JSON.parse(r.workspace_uris || "[]");
        const first = Array.isArray(uris) ? uris.find((u) => typeof u === "string" && u.startsWith("file://")) : undefined;
        if (first) cwd = decodeURIComponent(new URL(first).pathname);
      } catch {
        // no workspace
      }
      out.set(r.conversation_id, { cwd, parent: str(r.parent_conversation_id) });
    }
  } catch (err) {
    if (isBusy(err)) throw err;
    // an older store without these columns: sessions get no cwd
  } finally {
    db.close();
  }
  return out;
}

/** a result step that reports a failed tool call. */
function failed(step: any): boolean {
  if (!step) return false;
  if (step.type === "ERROR_MESSAGE") return true;
  if (step.source !== "MODEL" || step.type === "PLANNER_RESPONSE") return false;
  if (step.status === "ERROR" || step.status === "INVALID") return true;
  return step.type === "RUN_COMMAND" && typeof step.exit_code === "number" && step.exit_code !== 0;
}

export const collect: Collector = async (ctx) => {
  const roots = findRoots(ctx.home);
  if (!roots.length) return emptyResult(HARNESS);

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

  const seenConv = new Set<string>();
  const count = { conversations: 0, steps: 0, noLog: 0, bothRoots: 0, noModel: 0, agentSessions: 0 };
  const skipped = { system: 0, agent: 0, agentSession: 0, empty: 0 };

  for (const root of roots) {
    const summaries = readSummaries(root);
    for (const conv of readdirSync(join(root, "brain")).sort()) {
      const logs = join(root, "brain", conv, ".system_generated", "logs");
      const files = ["transcript_full.jsonl", "transcript.jsonl"].map((f) => join(logs, f)).filter((f) => existsSync(f));
      if (!files.length) {
        count.noLog++;
        continue;
      }
      // the same conversation in a second root is counted once
      if (seenConv.has(conv)) {
        count.bothRoots++;
        continue;
      }
      seenConv.add(conv);

      // one record per step_index + type. the two log files hold the same steps
      const steps = new Map<string, any>();
      for (const file of files) {
        await eachJsonLine(file, (row) => {
          if (typeof row?.step_index !== "number" || typeof row.type !== "string") return;
          const key = `${row.step_index}:${row.type}`;
          if (!steps.has(key)) steps.set(key, row);
        });
      }
      if (!steps.size) continue;
      count.conversations++;
      count.steps += steps.size;
      const ordered = [...steps.values()].sort((a, b) => a.step_index - b.step_index);
      const byIndex = new Map<number, any>();
      for (const s of ordered) if (!byIndex.has(s.step_index)) byIndex.set(s.step_index, s);

      const info = summaries.get(conv) ?? {};
      let agentSession = Boolean(info.parent);
      let start = Infinity;
      let end = 0;
      let firstInput = true;

      for (const s of ordered) {
        const ts = toMs(s.created_at);
        if (!ts) continue;
        see(ts);
        start = Math.min(start, ts);
        end = Math.max(end, ts);

        if (s.type === "USER_INPUT") {
          const c = cleanPrompt(typeof s.content === "string" ? s.content : "");
          // the first message of a conversation that an agent wrote marks a subagent session
          if (firstInput && c.by === "agent") agentSession = true;
          firstInput = false;
          if (c.by === "system") skipped.system++;
          else if (c.by === "agent") skipped.agent++;
          else if (agentSession) skipped.agentSession++;
          else if (!c.text) skipped.empty++;
          else if (inWin(ts)) {
            const media = Array.isArray(s.media) ? s.media.length : s.media ? 1 : 0;
            const attachments = Math.max(media, c.attachments);
            out.prompts.push({ harness: HARNESS, sessionId: conv, ts, text: c.text, ...(attachments ? { attachments } : {}) });
          }
        } else if (s.type === "PLANNER_RESPONSE") {
          if (!inWin(ts)) continue;
          const split = typeof s.model === "string" ? splitEffort(s.model) : undefined;
          if (!split) count.noModel++;
          out.responses.push({
            harness: HARNESS,
            sessionId: conv,
            ts,
            model: split?.model,
            effort: split?.effort,
            input: num(s.input_tokens),
            output: num(s.output_tokens),
            cacheRead: num(s.cache_read_tokens),
            textWords: countWords(typeof s.content === "string" ? s.content : ""),
          });
          const calls: any[] = Array.isArray(s.tool_calls) ? s.tool_calls : [];
          calls.forEach((tc, k) => {
            const native = String(tc?.name ?? "unknown");
            const args = tc?.args && typeof tc.args === "object" ? tc.args : {};
            let kind: ToolKind = KINDS[native] ?? "other";
            if (native.startsWith("mcp_")) kind = "mcp";
            else if (/subagent/i.test(native)) kind = "agent";
            const rec: ToolRec = { harness: HARNESS, sessionId: conv, ts, name: native, kind };
            if (kind === "shell") rec.command = str(args.CommandLine);
            if (kind === "mcp") {
              if (native === "call_mcp_tool") {
                // a dispatcher: name the tool that it called
                rec.mcpServer = str(args.ServerName);
                if (str(args.ToolName)) rec.name = `mcp__${rec.mcpServer ?? "unknown"}__${args.ToolName}`;
              } else {
                // mcp_<server>_<tool>
                rec.mcpServer = native.slice(4).split("_")[0];
              }
            }
            if (kind === "read" || kind === "edit") {
              rec.filePath = str(args.AbsolutePath) ?? str(args.absolute_path) ?? str(args.Path) ?? str(args.TargetFile) ?? str(args.target_file);
            }
            // the result of call k is the step k + 1 places after the response
            if (failed(byIndex.get(s.step_index + 1 + k))) rec.error = true;
            out.tools.push(rec);
            if (kind === "agent") {
              out.spawns.push({ harness: HARNESS, sessionId: conv, ts, parentModel: split?.model, childType: native });
            }
          });
        }
      }

      if (agentSession) count.agentSessions++;
      if (end && start < ctx.to && end >= ctx.from) {
        out.sessions.push({
          harness: HARNESS,
          id: conv,
          startedAt: start,
          endedAt: end,
          ...(info.cwd ? { cwd: info.cwd } : {}),
          ...(agentSession ? { isSubagent: true } : {}),
          ...(info.parent ? { parentId: info.parent } : {}),
        });
      }
    }
  }

  if (hi) out.coverage = { from: lo, to: hi };
  ctx.log(`antigravity: ${roots.length} roots, ${count.conversations} conversations, ${count.steps} steps`);
  out.notes.push(
    `Steps are counted once per conversation, step index and step type: ${count.steps} steps in ${count.conversations} conversations from ${roots.length} root folders.`,
  );
  if (count.bothRoots) out.notes.push(`${count.bothRoots} conversations are in two root folders and are counted once.`);
  if (count.noLog) out.notes.push(`${count.noLog} conversations have no trace log and are skipped.`);
  if (skipped.system || skipped.agent || skipped.agentSession || skipped.empty)
    out.notes.push(
      `${skipped.system + skipped.agent + skipped.agentSession + skipped.empty} user input steps are not counted as prompts: ${skipped.system} wrapper messages (approval buttons, delegated task reports, automatic resume, protocol tests), ${skipped.agent} messages that an agent sent, ${skipped.agentSession} messages in conversations that an agent started, ${skipped.empty} with no text.`,
    );
  if (count.agentSessions)
    out.notes.push(`${count.agentSessions} conversations were started by an agent. They have isSubagent set.`);
  out.notes.push(
    "A T3 Code delegate brief with no marker looks the same as a human prompt in this store. Use the T3 collector's child threads to remove those prompts.",
  );
  if (count.noModel)
    out.notes.push(
      `${count.noModel} responses in this window have no model and no token counts: older trace logs do not record them.`,
    );
  out.notes.push("Input tokens do not include cached tokens. The logs have no cache write count and no reasoning token count.");
  out.notes.push(
    "Tool calls come from the tool_calls of each response. A tool call is marked as an error when its result step has an error status or a command exit code that is not zero.",
  );
  out.notes.push("The model id includes the effort level (a -high suffix). The suffix is moved to the effort field.");
  out.notes.push("The logs have no interrupt records and no pull request records. No subagent tool was seen on this machine.");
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
