// t3 code collector. t3 drives the other harnesses, so this returns orchestration
// facts (threads, runs, subagents, prs, schedules) and a crosswalk from native
// session ids to t3 threads. it also returns t3's own copy of the human's messages,
// model turns, tool calls and interruptions, because native stores prune old transcripts.
// the aggregator uses that copy only for sessions the native store no longer has.
//
// stores, both read-only:
// - ~/.t3/userdata/statev2.sqlite  the live v2 store (wal). runs start 2026-10-16.
// - ~/.t3/userdata/state.sqlite    the legacy v1 store. its threads and messages are
//   already imported into v2, but its turns (the v1 runs) are not, so they come from here.
import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { T3Collector, T3Result, T3Run, T3Subagent, T3Thread, T3Tool, T3Turn, ToolKind } from "../types.ts";
import { isBusy, openReadOnly, openStore, summarize, toMs, walk, yearWindow } from "./util.ts";

// option ids that carry the reasoning effort. "reasoning" is the v1 cursor spelling.
const EFFORT_IDS = "'effort','reasoningEffort','reasoning_effort','thought_level','reasoning'";

/** sql for the effort value inside a modelSelection json expression */
function effortSql(modelSelection: string): string {
  return `(select json_extract(o.value,'$.value') from json_each(${modelSelection},'$.options') o
    where json_extract(o.value,'$.id') in (${EFFORT_IDS}) limit 1)`;
}

/** run a query. a missing table or column gives an empty list and a note, never a throw. */
function all<T>(db: Database, notes: string[], label: string, sql: string, ...params: (string | number)[]): T[] {
  try {
    return db.query(sql).all(...params) as T[];
  } catch (e) {
    if (isBusy(e)) throw e;
    notes.push(`t3: could not read ${label}: ${(e as Error).message}`);
    return [];
  }
}

const str = (v: unknown): string | undefined => (v === null || v === undefined || v === "" ? undefined : String(v));
const ms = (v: unknown): number | undefined => toMs(v) || undefined;

interface RunInfo {
  run: T3Run;
  ordinal: number;
}

/** the provider instance and native session a record belongs to */
interface Session {
  provider?: string;
  nativeId?: string;
}

// the text t3 stores when the human sends attachments with no words
const ATTACH_ONLY = "[User attached one or more files without additional text. Respond using the conversation context and the attached files.]";

/**
 * the words the human typed, without what t3 adds around them:
 * - the placeholder for a message that is only attachments
 * - the terminal lines t3 pastes under an @terminal mention
 * - the markdown links t3 writes for attached images, files and threads (t3-context://)
 * - the agent's question in front of an answer (message id "async-answer:...")
 */
const ANSWER_ID = "async-answer:";

/** true when every answer is the label of an option that the agent offered */
function onlyOptions(questions: string | null, answers: string | null): boolean {
  try {
    const labels = new Set<string>();
    for (const q of JSON.parse(questions ?? "[]")) for (const o of q?.options ?? []) labels.add(String(o?.label ?? o).trim());
    const given = Object.values(JSON.parse(answers ?? "{}")).flat().map((v) => String(v).trim()).filter(Boolean);
    // several options of one question can be stored as one text with commas or lines between them
    return given.length > 0 && given.every((v) => labels.has(v) || v.split(/, |\n/).every((part) => labels.has(part.trim())));
  } catch {
    return false;
  }
}

function humanText(id: string, raw: string | null, answers: Map<string, string>): { text: string; how: string } {
  const t = raw ?? "";
  if (id.startsWith(ANSWER_ID)) {
    const known = answers.get(id.slice(ANSWER_ID.length));
    if (known !== undefined) return { text: known.trim(), how: "answerFromRequest" };
    // no request item for this answer: the stored text is one question line, then the answer
    const nl = t.indexOf("\n");
    return { text: (nl >= 0 ? t.slice(nl + 1) : t).trim(), how: "answerAfterFirstLine" };
  }
  let out = t;
  let how = "asStored";
  if (out.includes(ATTACH_ONLY)) {
    out = out.replace(ATTACH_ONLY, "");
    how = "attachmentPlaceholder";
  }
  if (out.includes("<terminal_context>")) {
    out = out.replace(/<terminal_context>[\s\S]*?<\/terminal_context>/g, "");
    how = "terminalContext";
  }
  if (out.includes("t3-context://")) {
    out = out.replace(/!?\[[^\]\n]*\]\(t3-context:\/\/[^)\s]*\)/g, "");
    how = "contextLinks";
  }
  return { text: out.trim(), how };
}

// dynamic tool names that are not mcp calls although they look like "namespace.tool"
const NOT_MCP = /^(?:[\w-]+\.js|image_gen\..+|codex\..+)$/;

/** the kind of a dynamic tool call, from the tool name t3 stores */
function dynamicToolKind(name: string): { kind: ToolKind; mcpServer?: string } {
  // claude, cursor and devin: mcp__<server>__<tool>
  const mcp = /^mcp__(.+?)__.+$/.exec(name);
  if (mcp) return { kind: "mcp", mcpServer: mcp[1] };
  // devin's own wording for an mcp call
  const called = /^Called \S+ from (\S+)$/.exec(name) ?? /^(?:Listed|Failed to list) MCP tools for (\S+)$/.exec(name);
  if (called) return { kind: "mcp", mcpServer: called[1] };
  if (/^Invoked skill /.test(name) || name === "Skill") return { kind: "skill" };
  switch (name) {
    case "Read":
    case "view_image":
      return { kind: "read" };
    case "Edit":
    case "Write":
    case "MultiEdit":
    case "NotebookEdit":
      return { kind: "edit" };
    case "Grep":
    case "Glob":
      return { kind: "search" };
    case "WebSearch":
    case "WebFetch":
    case "webSearch":
    case "webFetch":
      return { kind: "web" };
    case "Agent":
    case "Task":
    case "Workflow":
      return { kind: "agent" };
    case "TodoWrite":
    case "ExitPlanMode":
    case "EnterPlanMode":
    case "AskUserQuestion":
    case "ask_user_question":
    case "update_plan":
      return { kind: "plan" };
    case "Bash":
      return { kind: "shell" };
    case "ReadMcpResourceTool":
    case "ListMcpResourcesTool":
    case "mcp_list_tools":
    case "getMcpTools":
      return { kind: "mcp" };
  }
  // codex and antigravity: <server>.<tool>, where the server can have dots (codex_apps.gmail)
  const dotted = /^([\w-]+(?:\.[\w-]+)*)\.[\w-]+$/.exec(name);
  if (dotted && !NOT_MCP.test(name)) return { kind: "mcp", mcpServer: dotted[1] };
  return { kind: "other" };
}

// turn item types that are not tool calls, with why. listed so a new type shows up in the notes.
const NOT_A_TOOL = new Set([
  "user_message", "assistant_message", "reasoning", "checkpoint", "compaction", "error", "handoff", "notification",
  "system_notice", "thread_created", "approval_request", "secret_request", "link_request",
  "run_interrupt_request", "run_interrupt_result",
]);

export const collect: T3Collector = async (ctx) => {
  const out: T3Result = {
    found: false,
    threads: [],
    runs: [],
    subagents: [],
    prs: [],
    schedules: { total: 0, enabled: 0, runCount: 0 },
    nativeSessions: [],
    userMessages: [],
    turns: [],
    tools: [],
    interrupts: [],
    notes: [],
  };
  const turns = out.turns!;
  const tools = out.tools!;
  const interrupts = out.interrupts!;
  const dir = join(ctx.home, ".t3", "userdata");
  const v2 = openStore(join(dir, "statev2.sqlite"));
  const legacy = openStore(join(dir, "state.sqlite"));
  if (!v2 && !legacy) return out;
  out.found = true;

  const notes = out.notes;
  const inWindow = (t: number | undefined): t is number => t !== undefined && t >= ctx.from && t < ctx.to;
  const fromIso = new Date(ctx.from).toISOString();
  const toIso = new Date(ctx.to).toISOString();
  let covFrom = Infinity;
  let covTo = 0;
  const cover = (t: number | undefined) => {
    if (!t) return;
    if (t < covFrom) covFrom = t;
    if (t > covTo) covTo = t;
  };

  // every v2 thread id, deleted ones too, so a deleted thread is never revived from the legacy store
  const v2ThreadIds = new Set<string>();
  const parentOf = new Map<string, string>();
  const allRuns: T3Run[] = [];
  // v2 runs by id and by thread, used to resolve subagent parents and children
  const runById = new Map<string, T3Run>();
  const runsByThread = new Map<string, RunInfo[]>();
  let firstV2RunAt = Infinity;
  // the provider thread a v2 run ran in, and the run each user message started (v2 and v1)
  const runPth = new Map<string, string>();
  const runByMessage = new Map<string, T3Run>();
  // provider thread id -> its provider instance and native session id
  const pthInfo = new Map<string, Session>();
  // a provider-native subagent thread -> the parent run that started it
  const childRun = new Map<string, string>();
  // v1 native session ids by thread and provider, from the resume cursors
  const legacyNative = new Map<string, string>();
  // human messages wait here until the v1 runs are known too
  const pendingMessages: { id: string; threadId: string; runId: string | null; ts: number; text: string; attachments: number; click?: boolean }[] = [];

  try {
    if (v2) {
      // ---- threads -------------------------------------------------------
      ctx.log("t3: reading threads");
      const projects = new Map<string, { title?: string; root?: string }>();
      for (const p of all<{ project_id: string; title: string | null; workspace_root: string | null }>(
        v2, notes, "projects", "select project_id, title, workspace_root from projection_projects",
      )) {
        projects.set(p.project_id, { title: str(p.title), root: str(p.workspace_root) });
      }

      const threadRows = all<{
        thread_id: string;
        project_id: string | null;
        created_at: string;
        updated_at: string;
        archived_at: string | null;
        deleted_at: string | null;
        created_by: string | null;
        source: string | null;
        rel: string | null;
        parent: string | null;
        has_worktree: number | null;
        origin: string | null;
      }>(
        v2, notes, "threads",
        `select thread_id, project_id, created_at, updated_at, archived_at, deleted_at,
           json_extract(payload_json,'$.createdBy') as created_by,
           json_extract(payload_json,'$.creationSource') as source,
           json_extract(payload_json,'$.lineage.relationshipToParent') as rel,
           json_extract(payload_json,'$.lineage.parentThreadId') as parent,
           json_type(payload_json,'$.worktreePath') = 'text' as has_worktree,
           json_extract(payload_json,'$.historyOrigin') as origin
         from orchestration_v2_projection_threads`,
      );
      const liveThreadUpdated = new Map<string, number>();
      const childBy: Record<string, number> = {};
      let deleted = 0;
      let nativeImports = 0;
      let v1Imports = 0;
      for (const t of threadRows) {
        v2ThreadIds.add(t.thread_id);
        if (t.parent) parentOf.set(t.thread_id, t.parent);
        if (t.deleted_at) {
          deleted++;
          continue;
        }
        const createdAt = toMs(t.created_at);
        const updatedAt = toMs(t.updated_at) || createdAt;
        liveThreadUpdated.set(t.thread_id, updatedAt);
        cover(createdAt);
        cover(updatedAt);
        if (!inWindow(createdAt)) continue;
        // the signal: payload.createdBy is "agent" for every thread an agent made (a delegate
        // or thread launch through the t3 mcp tools, a provider-native subagent, a scheduled
        // task's own thread). lineage "subagent" marks the delegated children among them.
        const isChild = t.created_by === "agent" || t.rel === "subagent";
        if (isChild) {
          const k = `${t.source ?? "?"}/${t.rel ?? "top-level"}`;
          childBy[k] = (childBy[k] ?? 0) + 1;
        }
        if (t.thread_id.startsWith("import:")) nativeImports++;
        else if (t.origin === "v1_import") v1Imports++;
        const project = t.project_id ? projects.get(t.project_id) : undefined;
        const rec: T3Thread = {
          id: t.thread_id,
          createdAt,
          updatedAt,
          project: project?.title,
          projectRoot: project?.root,
          hasWorktree: t.has_worktree === 1,
          isChild,
          archived: t.archived_at !== null,
        };
        out.threads.push(rec);
      }
      notes.push(
        `threads: ${out.threads.length} in the window (${deleted} soft-deleted threads left out, any year). ` +
          `isChild comes from the thread payload: createdBy = "agent" or lineage.relationshipToParent = "subagent". ` +
          `child threads by creationSource/lineage: ${JSON.stringify(childBy)}. a fork made by the human is not a child.`,
      );
      if (nativeImports || v1Imports) {
        notes.push(
          `threads: ${nativeImports} threads have an id that starts with "import:". t3 v1 imported them from a native ` +
            `claude or codex transcript, so the human did not start them in t3 and their createdAt is the native ` +
            `session's time. ${v1Imports} more threads came from the v1 store (historyOrigin = v1_import).`,
        );
      }

      // ---- runs ----------------------------------------------------------
      ctx.log("t3: reading runs");
      const runRows = all<{
        run_id: string;
        thread_id: string;
        ordinal: number;
        provider: string;
        status: string | null;
        requested_at: string;
        completed_at: string | null;
        started_at: string | null;
        model: string | null;
        effort: string | null;
        pth: string | null;
        user_message_id: string | null;
      }>(
        v2, notes, "runs",
        `select r.run_id, r.thread_id, r.ordinal, r.provider, r.status, r.requested_at, r.completed_at,
           r.provider_thread_id as pth, json_extract(r.payload_json,'$.userMessageId') as user_message_id,
           json_extract(r.payload_json,'$.startedAt') as started_at,
           json_extract(r.payload_json,'$.modelSelection.model') as model,
           ${effortSql("json_extract(r.payload_json,'$.modelSelection')")} as effort
         from orchestration_v2_projection_runs r`,
      );
      for (const r of runRows) {
        const requestedAt = toMs(r.requested_at);
        if (!requestedAt) continue;
        const run: T3Run = {
          id: r.run_id,
          threadId: r.thread_id,
          provider: r.provider,
          model: str(r.model),
          effort: str(r.effort),
          requestedAt,
          startedAt: ms(r.started_at),
          completedAt: ms(r.completed_at),
          status: str(r.status),
        };
        if (requestedAt < firstV2RunAt) firstV2RunAt = requestedAt;
        runById.set(run.id, run);
        if (r.pth) runPth.set(run.id, r.pth);
        if (r.user_message_id) runByMessage.set(r.user_message_id, run);
        let list = runsByThread.get(run.threadId);
        if (!list) runsByThread.set(run.threadId, (list = []));
        list.push({ run, ordinal: r.ordinal });
        allRuns.push(run);
      }
      for (const list of runsByThread.values()) list.sort((a, b) => a.ordinal - b.ordinal);
      if (Number.isFinite(firstV2RunAt)) {
        notes.push(
          `runs: the v2 store holds runs from ${new Date(firstV2RunAt).toISOString().slice(0, 10)} on. ` +
            `provider is the t3 provider instance id (claudeAgent, codex, cursor, antigravity, acpRegistry_devin = devin). ` +
            `deleting a thread also deletes its runs, so runs of deleted threads are gone from the store.`,
        );
      }

      // ---- subagents -----------------------------------------------------
      ctx.log("t3: reading subagents");
      const subRows = all<{
        origin: string;
        status: string | null;
        started_at: string | null;
        completed_at: string | null;
        updated_at: string;
        thread_id: string;
        child_thread_id: string | null;
        run_id: string | null;
        provider: string | null;
        driver: string | null;
        model: string | null;
      }>(
        v2, notes, "subagents",
        `select origin, status, started_at, completed_at, updated_at, thread_id, child_thread_id, run_id, provider, driver,
           coalesce(json_extract(payload_json,'$.model'), json_extract(payload_json,'$.modelSelection.model'),
                    json_extract(payload_json,'$.executedModel')) as model
         from orchestration_v2_projection_subagents`,
      );
      // the run that was active in a thread at a given time: the last one requested before it.
      // a nested native subagent has no runs of its own, so walk up to the thread that has.
      const runAt = (threadId: string, at: number): T3Run | undefined => {
        let id: string | undefined = threadId;
        for (let depth = 0; id && depth < 6; depth++) {
          const list = runsByThread.get(id);
          if (list) {
            let hit: T3Run | undefined;
            for (const { run } of list) if (run.requestedAt <= at && (!hit || run.requestedAt > hit.requestedAt)) hit = run;
            if (hit) return hit;
          }
          id = parentOf.get(id);
        }
        return undefined;
      };
      const got = { rows: 0, parentThread: 0, childThread: 0, parentModel: 0, parentProvider: 0, childModel: 0, childProvider: 0, completedAt: 0 };
      const how = { parentByRunId: 0, parentByTime: 0, parentProviderFromRow: 0, childModelFromRow: 0, childModelFromFirstRun: 0, remote: 0 };
      for (const s of subRows) {
        if (s.origin === "provider_native" && s.child_thread_id && s.run_id) childRun.set(s.child_thread_id, s.run_id);
        const startedAt = toMs(s.started_at) || toMs(s.updated_at);
        cover(startedAt);
        if (!inWindow(startedAt)) continue;
        let parent = s.run_id ? runById.get(s.run_id) : undefined;
        if (parent) how.parentByRunId++;
        else if ((parent = runAt(s.thread_id, startedAt))) how.parentByTime++;
        const childFirst = s.child_thread_id ? runsByThread.get(s.child_thread_id)?.[0]?.run : undefined;
        let parentProvider = parent?.provider;
        // a provider-native subagent runs inside its parent's own harness
        if (!parentProvider && s.origin === "provider_native" && s.provider) {
          parentProvider = s.provider;
          how.parentProviderFromRow++;
        }
        const childModel = str(s.model) ?? childFirst?.model;
        if (str(s.model)) how.childModelFromRow++;
        else if (childModel) how.childModelFromFirstRun++;
        if (s.driver === "remote") how.remote++;
        const rec: T3Subagent = {
          origin: s.origin,
          startedAt,
          completedAt: ms(s.completed_at),
          parentThreadId: s.thread_id,
          childThreadId: str(s.child_thread_id),
          parentModel: parent?.model,
          parentProvider,
          childModel,
          childProvider: str(s.provider) ?? childFirst?.provider,
          status: str(s.status),
        };
        got.rows++;
        if (rec.parentThreadId) got.parentThread++;
        if (rec.childThreadId) got.childThread++;
        if (rec.parentModel) got.parentModel++;
        if (rec.parentProvider) got.parentProvider++;
        if (rec.childModel) got.childModel++;
        if (rec.childProvider) got.childProvider++;
        if (rec.completedAt) got.completedAt++;
        out.subagents.push(rec);
      }
      notes.push(
        `subagents: field coverage ${JSON.stringify(got)}. how they were resolved: ${JSON.stringify(how)}. ` +
          `parentByTime = the row has no run id, so the parent is the last run requested in the parent thread before ` +
          `the subagent started. remote = the child ran on a linked machine and has no local child thread. ` +
          `origin app_owned = a t3 delegate with its own t3 thread and its own native session; provider_native = the ` +
          `harness's own subagent (claude Task, codex collab agent), which the native store also records.`,
      );

      // ---- pull requests -------------------------------------------------
      ctx.log("t3: reading pull requests");
      const prByUrl = new Map<string, { url: string; ts: number; threadId: string }>();
      const addPr = (url: string | null, ts: number, threadId: string, onlyIfNew: boolean) => {
        if (!url || !ts) return;
        const key = url.trim().replace(/\/+$/, "");
        const prev = prByUrl.get(key);
        if (prev && (onlyIfNew || prev.ts <= ts)) return;
        prByUrl.set(key, { url: key, ts, threadId });
      };
      let prEntries = 0;
      for (const p of all<{ thread_id: string; url: string | null; linked_at: string | null }>(
        v2, notes, "thread pull requests",
        `select t.thread_id, json_extract(p.value,'$.url') as url, json_extract(p.value,'$.linkedAt') as linked_at
         from orchestration_v2_projection_threads t, json_each(t.payload_json,'$.pullRequests') p
         where t.deleted_at is null`,
      )) {
        prEntries++;
        addPr(p.url, toMs(p.linked_at) || liveThreadUpdated.get(p.thread_id) || 0, p.thread_id, false);
      }
      // the v1 link table, copied into the v2 file
      for (const p of all<{ thread_id: string; url: string | null; linked_at: string | null }>(
        v2, notes, "legacy pull request links", "select thread_id, url, linked_at from projection_thread_pull_requests",
      )) {
        if (liveThreadUpdated.has(p.thread_id)) addPr(p.url, toMs(p.linked_at), p.thread_id, false);
      }
      // the pr of the branch a thread sits on. it has no link time, and many threads share one,
      // so it only counts when the url is not linked anywhere else. time = the thread's updatedAt.
      const linkedCount = prByUrl.size;
      const branchSeen = new Map<string, { ts: number; threadId: string }>();
      for (const p of all<{ thread_id: string; updated_at: string; b: string | null; l: string | null }>(
        v2, notes, "branch pull requests",
        `select thread_id, updated_at, json_extract(payload_json,'$.branchPullRequest.url') as b,
           json_extract(payload_json,'$.linkedPullRequest.url') as l
         from orchestration_v2_projection_threads
         where deleted_at is null and (json_type(payload_json,'$.branchPullRequest') = 'object'
           or json_type(payload_json,'$.linkedPullRequest') = 'object')`,
      )) {
        for (const url of [p.b, p.l]) {
          if (!url) continue;
          const ts = toMs(p.updated_at);
          const prev = branchSeen.get(url);
          if (!prev || ts < prev.ts) branchSeen.set(url, { ts, threadId: p.thread_id });
        }
      }
      for (const [url, v] of branchSeen) addPr(url, v.ts, v.threadId, true);
      for (const pr of prByUrl.values()) if (inWindow(pr.ts)) out.prs.push(pr);
      out.prs.sort((a, b) => a.ts - b.ts);
      notes.push(
        `prs: ${prEntries} link entries on live threads give ${linkedCount} unique urls (time = the earliest linkedAt). ` +
          `${prByUrl.size - linkedCount} more urls come only from branchPullRequest, with the thread's updatedAt as time. ` +
          `a link means a thread was tied to the pr, not that the thread opened it.`,
      );

      // ---- schedules -----------------------------------------------------
      const sched = all<{ total: number; enabled: number | null; run_count: number | null }>(
        v2, notes, "scheduled tasks",
        "select count(*) as total, sum(enabled = 1) as enabled, sum(run_count) as run_count from scheduled_tasks",
      )[0];
      if (sched) out.schedules = { total: sched.total, enabled: sched.enabled ?? 0, runCount: sched.run_count ?? 0 };
      notes.push(
        "schedules: totals of the scheduled_tasks table as it is now, not cut to the window. run_count is t3's own " +
          "counter per task, and a deleted task takes its counter with it.",
      );

      // ---- crosswalk: native session id -> t3 thread ---------------------
      ctx.log("t3: reading the native session crosswalk");
      // sessions that t3 v1 imported from a native store. t3 did not start these.
      const imported = new Set<string>();
      for (const id of v2ThreadIds) {
        const m = /^import:[^:]+:(.+)$/.exec(id);
        if (m) imported.add(m[1]!);
      }
      for (const r of all<{ id: string | null }>(
        v2, notes, "imported transcripts",
        `select json_extract(e.value,'$.providerSessionId') as id
         from provider_session_runtime r, json_each(r.runtime_payload_json,'$.importedTranscripts') e`,
      )) {
        if (r.id) imported.add(r.id);
      }
      const seenNative = new Set<string>();
      const xw = { fromProviderThreads: 0, fromLegacyCursors: 0, importedLeftOut: 0 };
      const addNative = (nativeId: string | null, provider: string | null, threadId: string | null, legacyRow: boolean) => {
        if (!nativeId || !provider || !threadId) return;
        if (imported.has(nativeId)) {
          xw.importedLeftOut++;
          return;
        }
        const key = `${provider}\n${nativeId}`;
        if (seenNative.has(key)) return;
        seenNative.add(key);
        if (legacyRow) xw.fromLegacyCursors++;
        else xw.fromProviderThreads++;
        out.nativeSessions.push({ nativeId, provider, threadId });
      };
      // v2: one provider thread per native session. nativeThreadRef.nativeId is the harness's own id.
      for (const r of all<{ pth: string; native_id: string | null; provider: string; thread_id: string | null }>(
        v2, notes, "provider threads",
        `select provider_thread_id as pth, json_extract(payload_json,'$.nativeThreadRef.nativeId') as native_id, provider, thread_id
         from orchestration_v2_projection_provider_threads`,
      )) {
        pthInfo.set(r.pth, { provider: r.provider, nativeId: str(r.native_id) });
        addNative(r.native_id, r.provider, r.thread_id, false);
      }
      // v1: the resume cursor of each legacy thread. claude keeps the session id in "resume",
      // codex in "threadId", cursor in "sessionId".
      for (const r of all<{ native_id: string | null; provider: string; thread_id: string }>(
        v2, notes, "legacy resume cursors",
        `select case provider_name
             when 'claudeAgent' then json_extract(resume_cursor_json,'$.resume')
             when 'codex' then json_extract(resume_cursor_json,'$.threadId')
             else coalesce(json_extract(resume_cursor_json,'$.sessionId'), json_extract(resume_cursor_json,'$.threadId'))
           end as native_id,
           coalesce(provider_instance_id, provider_name) as provider, thread_id
         from provider_session_runtime where thread_id not like 'import:%'`,
      )) {
        if (r.native_id && r.provider) legacyNative.set(`${r.thread_id}\n${r.provider}`, r.native_id);
        addNative(r.native_id, r.provider, r.thread_id, true);
      }
      notes.push(
        `crosswalk: ${out.nativeSessions.length} native session ids, not cut to the window (${JSON.stringify(xw)}). ` +
          `v2 ids come from provider_threads.payload.nativeThreadRef.nativeId, v1 ids from provider_session_runtime.resume_cursor_json. ` +
          `a session that t3 v1 imported from the harness's own store ("import:" threads) is left out, because the t3 store ` +
          `does not show that t3 started it; a few of them were started by an older t3, which only the native store can ` +
          `tell (codex threads.originator, claude entrypoint). ids of deleted t3 threads stay in the list. ` +
          `claude ids are the transcript file name, codex ids are threads.id in state_5.sqlite, cursor ids are the ` +
          `agent-transcripts folder name, devin ids are sessions.id, antigravity ids are the conversation file name. ` +
          `provider-native subagent transcripts (claude agent-<id>.jsonl) are not listed: find them through their parent session.`,
      );
      const agRoot = join(dir, "providers", "antigravity");
      if (existsSync(agRoot)) {
        notes.push(
          `crosswalk: antigravity sessions run by t3 are stored under ${agRoot}/<instance>/antigravity-acp/ ` +
            `(conversations/<id>.db and brain/<id>/), not under ~/.gemini/antigravity-cli. claude, codex, cursor and devin ` +
            `sessions run by t3 are written to the harness's usual store.`,
        );
      }

      // ---- user messages -------------------------------------------------
      ctx.log("t3: reading user messages");
      const msgWhere = `m.role = 'user' and m.created_at >= ? and m.created_at < ?`;
      const msgRows = all<{
        message_id: string;
        thread_id: string;
        run_id: string | null;
        created_at: string;
        text: string | null;
        attachments: number | null;
      }>(
        v2, notes, "user messages",
        `select m.message_id, m.thread_id, m.run_id, m.created_at, json_extract(m.payload_json,'$.text') as text,
           json_array_length(m.payload_json,'$.attachments') as attachments
         from orchestration_v2_projection_messages m
         where ${msgWhere}
           and json_extract(m.payload_json,'$.createdBy') = 'user'
           and m.message_id not like 'import:%' and m.message_id not like 'limit-resume:%'
           and json_type(m.payload_json,'$.idleCompaction') is null
           and json_type(m.payload_json,'$.notification') is null`,
        fromIso, toIso,
      );
      // the answers the human gave to an agent's questions, by request id. the message row of an
      // answer holds "question, new line, answer", so the answer alone comes from the request item.
      const answers = new Map<string, string>();
      // answers that are only options the human clicked: nothing was typed, so they are not prompts
      const clicked = new Set<string>();
      for (const a of all<{ rid: string | null; answers: string | null; questions: string | null; picked: string | null }>(
        v2, notes, "question answers",
        `select json_extract(i.payload_json,'$.requestId') as rid,
           (select group_concat(a.value, char(10)) from json_each(i.payload_json,'$.questionAnswer.answers') a) as answers,
           json_extract(i.payload_json,'$.questions') as questions, json_extract(i.payload_json,'$.questionAnswer.answers') as picked
         from orchestration_v2_projection_turn_items i where i.type = 'user_input_request'`,
      )) {
        if (!a.rid || a.answers === null) continue;
        answers.set(a.rid, a.answers);
        if (onlyOptions(a.questions, a.picked)) clicked.add(a.rid);
      }
      let clicks = 0;
      const stripped: Record<string, number> = {};
      for (const m of msgRows) {
        const click = m.message_id.startsWith(ANSWER_ID) && clicked.has(m.message_id.slice(ANSWER_ID.length));
        if (click) clicks++;
        const { text, how } = humanText(m.message_id, m.text, answers);
        stripped[how] = (stripped[how] ?? 0) + 1;
        pendingMessages.push({ id: m.message_id, threadId: m.thread_id, runId: m.run_id, ts: toMs(m.created_at), text, attachments: m.attachments ?? 0, ...(click && { click }) });
      }
      const userRoleTotal = all<{ n: number }>(
        v2, notes, "user message count",
        `select count(*) as n from orchestration_v2_projection_messages m where ${msgWhere}`, fromIso, toIso,
      )[0]?.n ?? 0;
      notes.push(
        `userMessages: ${msgRows.length} of ${userRoleTotal} user-role rows in the window. only messages the human ` +
          `wrote in t3 are kept (payload.createdBy = "user"). left out: prompts that agents, schedules and delegate ` +
          `results send as user-role rows (createdBy = "agent"), rows imported from native transcripts (id "import:..."), ` +
          `automatic idle-compaction and limit-resume rows. ${clicks} of them are answers to an agent's question that are ` +
          `only options the human clicked: they are marked and do not count as prompts, but a run ends at one.`,
        `userMessages: text is what the human wrote, and chars is its length. what t3 adds is taken out ` +
          `(${JSON.stringify(stripped)}): attachmentPlaceholder = the fixed sentence t3 stores for a message with ` +
          `attachments and no words (text is then empty); contextLinks = markdown links to attached images, files and ` +
          `threads (t3-context://...); terminalContext = the terminal lines under an @terminal mention; ` +
          `answerFromRequest = the row holds the agent's question and the answer, and only the answer is kept, read ` +
          `from the question's own turn item; answerAfterFirstLine = that item is missing, so the first line (the ` +
          `question) is dropped. slash commands such as ` +
          `/compact are kept as they are. attachments is the length of payload.attachments.`,
      );

      // ---- sessions of turns and turn items --------------------------------
      // a driver name is the provider instance or its prefix (driver acpRegistry, instance acpRegistry_devin)
      const sameProvider = (provider: string, driver: string | null) =>
        !driver || provider === driver || provider.startsWith(`${driver}_`);
      const sessionOfRun = (run: T3Run): Session => {
        const pth = runPth.get(run.id);
        return { provider: run.provider, nativeId: pth ? pthInfo.get(pth)?.nativeId : undefined };
      };
      const sessionHow = { byProviderThread: 0, byRun: 0, bySubagentParent: 0, byTime: 0, driverOnly: 0 };
      // items of a provider-native subagent (claude Task, cursor) sit in a child thread that has no
      // provider thread and no run. they get the session of the parent run that started the subagent.
      const sessionOf = (threadId: string, runId: string | null, pthId: string | null, driver: string | null, at: number): Session => {
        const direct = pthId ? pthInfo.get(pthId) : undefined;
        if (direct) {
          sessionHow.byProviderThread++;
          return direct;
        }
        const own = runId ? runById.get(runId) : undefined;
        const parent = own ? undefined : runById.get(childRun.get(threadId) ?? "");
        const run = own ?? parent ?? runAt(threadId, at);
        if (!run || !sameProvider(run.provider, driver)) {
          sessionHow.driverOnly++;
          return { provider: driver ?? undefined };
        }
        if (own) sessionHow.byRun++;
        else if (parent) sessionHow.bySubagentParent++;
        else sessionHow.byTime++;
        return sessionOfRun(run);
      };

      // ---- turns -----------------------------------------------------------
      ctx.log("t3: reading provider turns");
      const childModel = new Map<string, string>();
      for (const s of subRows) if (s.child_thread_id && s.model) childModel.set(s.child_thread_id, s.model);
      const turnRows = all<{
        thread_id: string;
        pth: string;
        run_id: string | null;
        started_at: string | null;
        completed_at: string | null;
        model: string | null;
        usage_status: string | null;
        inp: number | null;
        cached: number | null;
        cache_write: number | null;
        outp: number | null;
        reasoning: number | null;
        other_in: number | null;
        other_out: number | null;
      }>(
        v2, notes, "provider turns",
        `select t.thread_id, t.provider_thread_id as pth, a.run_id, t.started_at, t.completed_at,
           json_extract(t.payload_json,'$.model') as model,
           json_extract(t.payload_json,'$.turnTokenUsage.usageStatus') as usage_status,
           json_extract(t.payload_json,'$.turnTokenUsage.inputTokens') as inp,
           json_extract(t.payload_json,'$.turnTokenUsage.cachedInputTokens') as cached,
           json_extract(t.payload_json,'$.turnTokenUsage.cacheCreationTokens') as cache_write,
           json_extract(t.payload_json,'$.turnTokenUsage.outputTokens') as outp,
           json_extract(t.payload_json,'$.turnTokenUsage.reasoningTokens') as reasoning,
           json_extract(t.payload_json,'$.turnTokenUsage.otherUsage.inputTokens') as other_in,
           json_extract(t.payload_json,'$.turnTokenUsage.otherUsage.outputTokens') as other_out
         from orchestration_v2_projection_provider_turns t
         left join orchestration_v2_projection_run_attempts a on a.attempt_id = t.run_attempt_id
         where coalesce(t.started_at, t.completed_at) >= ? and coalesce(t.started_at, t.completed_at) < ?`,
        fromIso, toIso,
      );
      const turnsByRun = new Map<string, { rec: T3Turn; start: number }[]>();
      const usage: Record<string, { turns: number; withTokens: number; partial: number; noUsage: number; otherInput: number; otherOutput: number }> = {};
      let turnsNoRun = 0;
      for (const t of turnRows) {
        const startedAt = toMs(t.started_at);
        const completedAt = toMs(t.completed_at);
        const ts = startedAt || completedAt;
        cover(ts);
        if (!inWindow(ts)) continue;
        const session = pthInfo.get(t.pth) ?? {};
        const run = t.run_id ? runById.get(t.run_id) : undefined;
        const provider = session.provider ?? run?.provider ?? "unknown";
        // a turn with no run is a provider-native subagent's own turn (codex collab agent)
        const ownRun = run && run.provider === provider ? run : undefined;
        if (!ownRun) turnsNoRun++;
        const rec: T3Turn = {
          threadId: t.thread_id,
          nativeId: session.nativeId,
          provider,
          ts,
          model: ownRun?.model ?? str(t.model) ?? childModel.get(t.thread_id),
          effort: ownRun?.effort,
        };
        const u = (usage[provider] ??= { turns: 0, withTokens: 0, partial: 0, noUsage: 0, otherInput: 0, otherOutput: 0 });
        u.turns++;
        if (t.inp !== null || t.outp !== null) {
          const cached = t.cached ?? 0;
          const cacheWrite = t.cache_write ?? 0;
          // every provider reports inputTokens as the whole prompt, cache reads and cache writes included
          rec.input = Math.max(0, (t.inp ?? 0) - cached - cacheWrite);
          rec.cacheRead = cached;
          rec.cacheWrite = cacheWrite;
          rec.output = t.outp ?? 0;
          rec.reasoning = t.reasoning ?? 0;
          u.withTokens++;
          if (t.usage_status === "partial") u.partial++;
          u.otherInput += t.other_in ?? 0;
          u.otherOutput += t.other_out ?? 0;
        } else {
          u.noUsage++;
        }
        if (startedAt && completedAt && completedAt >= startedAt) rec.durationMs = completedAt - startedAt;
        turns.push(rec);
        if (ownRun) {
          let list = turnsByRun.get(ownRun.id);
          if (!list) turnsByRun.set(ownRun.id, (list = []));
          list.push({ rec, start: ts });
        }
      }
      for (const list of turnsByRun.values()) list.sort((a, b) => a.start - b.start);
      // words of visible assistant text, counted in sql: every run of white space becomes one space
      // (char(1) and char(2) mark the spaces while the runs collapse), then words = spaces + 1.
      let wordMessages = 0;
      for (const m of all<{ run_id: string; created_at: string; words: number }>(
        v2, notes, "assistant message words",
        `select run_id, created_at, case when x = '' then 0 else length(x) - length(replace(x, ' ', '')) + 1 end as words
         from (select m.run_id, m.created_at,
                 trim(replace(replace(replace(
                   replace(replace(replace(json_extract(m.payload_json,'$.text'), char(10), ' '), char(13), ' '), char(9), ' '),
                   ' ', char(1) || char(2)), char(2) || char(1), ''), char(1) || char(2), ' ')) as x
               from orchestration_v2_projection_messages m
               where m.role = 'assistant' and m.run_id is not null)`,
      )) {
        const list = turnsByRun.get(m.run_id);
        if (!list) continue;
        // a run with a retry has two turns: the message belongs to the last one that started before it
        const at = toMs(m.created_at);
        let hit = list[0]!;
        for (const t of list) if (t.start <= at) hit = t;
        hit.rec.textWords = (hit.rec.textWords ?? 0) + (m.words ?? 0);
        wordMessages++;
      }
      notes.push(
        `turns: ${turns.length} provider turns in the window, v2 only (the v1 store has no token usage). ts = the turn's ` +
          `start. model and effort come from the turn's run; ${turnsNoRun} turns have no run (a codex subagent's own ` +
          `turns) and take the model from the turn itself or from the subagent row, with no effort. nativeId comes from ` +
          `the turn's provider thread.`,
        `turns: tokens come from turnTokenUsage, the usage of that one turn (usageScope = main_agent), not from the ` +
          `running tokenUsage snapshot. for every provider turnTokenUsage.inputTokens is the whole prompt: in all rows ` +
          `it is at least cachedInputTokens + cacheCreationTokens. so input = inputTokens - cachedInputTokens - ` +
          `cacheCreationTokens (fresh input), cacheRead = cachedInputTokens, cacheWrite = cacheCreationTokens (only claude ` +
          `and cursor report one; codex and antigravity give 0), output = outputTokens, reasoning = reasoningTokens. ` +
          `output includes reasoning: reasoning was never above output. a turn is one whole agent loop, so its tokens ` +
          `are the sum of all api calls in it, and cacheRead counts the same cached prompt once per call. ` +
          `per provider ${JSON.stringify(usage)}: noUsage = t3 stored no usage for the turn (devin never has one, ` +
          `cursor rarely), and its token fields are left out; partial = t3 marked the usage incomplete; ` +
          `otherInput/otherOutput = turnTokenUsage.otherUsage, tokens that t3 counted apart from the main agent ` +
          `(not added to any record). tokens of provider-native subagents are not in the turns.`,
        `turns: textWords = words of the assistant messages t3 stored for the turn's run (${wordMessages} messages), ` +
          `counted as runs of non-space text. it is left out when the run has no stored assistant message.`,
      );

      // ---- tool calls ------------------------------------------------------
      ctx.log("t3: reading turn items (tool calls)");
      const typeCounts = all<{ type: string; n: number }>(
        v2, notes, "turn item types",
        "select type, count(*) as n from orchestration_v2_projection_turn_items group by type order by n desc",
      );
      const TOOL_TYPES = ["command_execution", "dynamic_tool", "file_search", "web_search", "subagent", "todo_list", "proposed_plan", "user_input_request"];
      const itemWindow = `coalesce(json_extract(i.payload_json,'$.startedAt'), i.updated_at)`;
      const itemRows = all<{
        thread_id: string;
        run_id: string | null;
        pth: string | null;
        type: string;
        status: string | null;
        updated_at: string;
        started_at: string | null;
        driver: string | null;
        native_item: string | null;
        name: string | null;
        command: string | null;
        file_path: string | null;
        skill: string | null;
      }>(
        v2, notes, "turn items",
        `select i.thread_id, i.run_id, i.provider_thread_id as pth, i.type, i.status, i.updated_at,
           json_extract(i.payload_json,'$.startedAt') as started_at,
           json_extract(i.payload_json,'$.nativeItemRef.driver') as driver,
           case when i.type in ('dynamic_tool','user_input_request') then json_extract(i.payload_json,'$.nativeItemRef.nativeId') end as native_item,
           case i.type when 'dynamic_tool' then json_extract(i.payload_json,'$.toolName')
                       when 'subagent' then json_extract(i.payload_json,'$.origin') end as name,
           case i.type when 'command_execution' then json_extract(i.payload_json,'$.input') end as command,
           case i.type when 'dynamic_tool' then coalesce(
             json_extract(i.payload_json,'$.input.file_path'), json_extract(i.payload_json,'$.input.path'),
             json_extract(i.payload_json,'$.input.absolute_path'), json_extract(i.payload_json,'$.input.AbsolutePath'),
             json_extract(i.payload_json,'$.input.Path')) end as file_path,
           case i.type when 'dynamic_tool' then json_extract(i.payload_json,'$.input.skill') end as skill
         from orchestration_v2_projection_turn_items i
         where i.type in (${TOOL_TYPES.map((t) => `'${t}'`).join(",")})
           and ${itemWindow} >= ? and ${itemWindow} < ?`,
        fromIso, toIso,
      );
      const left = { workspacePreparation: 0, appOwnedSubagentItems: 0, questionsAlsoStoredAsTool: 0 };
      const addTool = (
        i: { thread_id: string; run_id: string | null; pth: string | null; status: string | null; updated_at: string; started_at: string | null; driver: string | null },
        name: string,
        kind: ToolKind,
        extra?: Partial<T3Tool>,
      ) => {
        const ts = toMs(i.started_at) || toMs(i.updated_at);
        cover(ts);
        if (!inWindow(ts)) return;
        const session = sessionOf(i.thread_id, i.run_id, i.pth, i.driver, ts);
        const rec: T3Tool = { threadId: i.thread_id, nativeId: session.nativeId, provider: session.provider ?? "unknown", ts, name, kind, ...extra };
        if (i.status === "failed") rec.error = true;
        tools.push(rec);
      };
      // claude's AskUserQuestion is stored twice: as a dynamic tool and as a user_input_request
      const askedAsTool = new Set<string>();
      const questions: typeof itemRows = [];
      for (const i of itemRows) {
        switch (i.type) {
          case "command_execution":
            // no driver: t3's own "Preparing workspace" step, not an agent's command
            if (!i.driver) left.workspacePreparation++;
            else addTool(i, i.type, "shell", { command: i.command ?? "" });
            break;
          case "dynamic_tool": {
            const name = i.name ?? "dynamic_tool";
            const { kind, mcpServer } = dynamicToolKind(name);
            const extra: Partial<T3Tool> = {};
            if (mcpServer) extra.mcpServer = mcpServer;
            if (kind === "read" && i.file_path) extra.filePath = String(i.file_path);
            if (kind === "skill") extra.skill = str(i.skill) ?? (name.replace(/^Invoked skill /, "") || undefined);
            if (kind === "plan" && i.native_item) askedAsTool.add(`${i.thread_id}\n${i.native_item}`);
            addTool(i, name, kind, extra);
            break;
          }
          case "file_search":
            addTool(i, i.type, "search");
            break;
          case "web_search":
            addTool(i, i.type, "web");
            break;
          case "subagent":
            // an app-owned subagent is a t3 delegate: the mcp call that made it (delegate_task) is
            // already a dynamic tool item, so only the harness's own subagents count here
            if (i.name === "provider_native") addTool(i, i.type, "agent");
            else left.appOwnedSubagentItems++;
            break;
          case "todo_list":
          case "proposed_plan":
            addTool(i, i.type, "plan");
            break;
          case "user_input_request":
            questions.push(i);
            break;
        }
      }
      for (const i of questions) {
        if (i.native_item && askedAsTool.has(`${i.thread_id}\n${i.native_item}`)) left.questionsAlsoStoredAsTool++;
        else addTool(i, i.type, "plan");
      }
      // file changes: the line counts come from the stored unified diff, counted in sql.
      // lines that start with + or -, less the "+++ " file headers (a "--- " header pairs with each).
      const fileRows = all<{
        thread_id: string;
        run_id: string | null;
        pth: string | null;
        status: string | null;
        updated_at: string;
        started_at: string | null;
        driver: string | null;
        file_path: string | null;
        plus: number | null;
        minus: number | null;
        headers: number | null;
      }>(
        v2, notes, "file changes",
        `select thread_id, run_id, pth, status, updated_at, started_at, driver, file_path,
           (length(d) - length(replace(d, char(10) || '+', ''))) / 2 as plus,
           (length(d) - length(replace(d, char(10) || '-', ''))) / 2 as minus,
           (length(d) - length(replace(d, char(10) || '+++ ', ''))) / 5 as headers
         from (select i.thread_id, i.run_id, i.provider_thread_id as pth, i.status, i.updated_at,
                 json_extract(i.payload_json,'$.startedAt') as started_at,
                 json_extract(i.payload_json,'$.nativeItemRef.driver') as driver,
                 json_extract(i.payload_json,'$.fileName') as file_path,
                 char(10) || json_extract(i.payload_json,'$.diffStr') as d
               from orchestration_v2_projection_turn_items i
               where i.type = 'file_change' and ${itemWindow} >= ? and ${itemWindow} < ?)`,
        fromIso, toIso,
      );
      let diffs = 0;
      for (const f of fileRows) {
        const extra: Partial<T3Tool> = { filePath: str(f.file_path) };
        if (f.plus !== null && f.minus !== null) {
          const headers = f.headers ?? 0;
          extra.linesAdded = Math.max(0, f.plus - headers);
          extra.linesRemoved = Math.max(0, f.minus - headers);
          diffs++;
        }
        addTool(f, "file_change", "edit", extra);
      }
      const known = new Set([...TOOL_TYPES, "file_change", ...NOT_A_TOOL]);
      const unknownTypes = typeCounts.filter((t) => !known.has(t.type)).map((t) => t.type);
      notes.push(
        `tools: ${tools.length} tool calls in the window, from orchestration_v2_projection_turn_items (v2 only). ` +
          `item types in the store, any year: ${typeCounts.map((t) => `${t.type} ${t.n}`).join(", ")}. ` +
          `mapping: command_execution -> shell (command = payload.input); file_change -> edit (filePath = payload.fileName); ` +
          `file_search -> search; web_search -> web; subagent with origin provider_native -> agent; todo_list, ` +
          `proposed_plan and user_input_request -> plan; dynamic_tool -> by its toolName: mcp__server__tool, server.tool ` +
          `(codex, antigravity) and devin's "Called x from server" -> mcp with mcpServer; Read and view_image -> read ` +
          `with filePath; Grep, Glob -> search; WebSearch, WebFetch -> web; Skill and "Invoked skill x" -> skill; ` +
          `AskUserQuestion, TodoWrite, ExitPlanMode -> plan; Agent, Task, Workflow -> agent; all other names -> other ` +
          `(ToolSearch, Monitor, cua_repl.js, ...). not tool calls, so left out: ${[...NOT_A_TOOL].join(", ")}.` +
          (unknownTypes.length ? ` item types this collector does not know, left out: ${unknownTypes.join(", ")}.` : ""),
        `tools: name is the toolName for a dynamic tool and the item type for all others (t3 stores no tool name for ` +
          `them). ts = the item's startedAt. error = the item's status is "failed". left out so nothing counts twice: ` +
          `${JSON.stringify(left)}. workspacePreparation = t3's own "Preparing workspace" command; appOwnedSubagentItems = ` +
          `a t3 delegate, already counted as its mcp call (delegate_task); questionsAlsoStoredAsTool = a question that ` +
          `is also a dynamic tool item (claude AskUserQuestion).`,
        `tools: linesAdded and linesRemoved come from the item's unified diff (${diffs} of ${fileRows.length} file changes ` +
          `have one). t3 cuts a stored diff at about 32,800 characters, so the counts of a very large change are too low. ` +
          `an added line whose own text starts with "++ " looks like a file header and is not counted.`,
        `tools: session of each record ${JSON.stringify(sessionHow)}. byProviderThread = the item names its provider thread; ` +
          `bySubagentParent and byTime = the item sits in a provider-native subagent's child thread (claude Task, cursor), ` +
          `which has no provider thread and no run, so it gets the provider and nativeId of the parent run that started ` +
          `the subagent. such a tool call is in the native store under the parent session's subagent transcripts. ` +
          `driverOnly = no run was found, so the provider is the item's driver and there is no nativeId.`,
      );

      // ---- interrupts ------------------------------------------------------
      // not cut in sql: one run can have a request and a result, and they must be seen together
      const irqRows = all<{
        id: string;
        thread_id: string;
        run_id: string | null;
        pth: string | null;
        type: string;
        updated_at: string;
        started_at: string | null;
        message: string | null;
      }>(
        v2, notes, "interrupt items",
        `select i.turn_item_id as id, i.thread_id, i.run_id, i.provider_thread_id as pth, i.type, i.updated_at,
           json_extract(i.payload_json,'$.startedAt') as started_at, json_extract(i.payload_json,'$.message') as message
         from orchestration_v2_projection_turn_items i
         where i.type in ('run_interrupt_request','run_interrupt_result')`,
      );
      // a request from the stop button has one of these messages. an agent that stops another
      // thread (t3_thread_interrupt) gives its own reason, and that is not the human.
      const HUMAN_STOP = new Set(["Interrupt requested", "Stopped by user"]);
      const stops = new Map<string, { human: boolean; ts: number; row: (typeof irqRows)[number] }>();
      const irq = { humanRequests: 0, agentRequests: 0, resultOnly: 0, statusOnly: 0 };
      for (const want of ["run_interrupt_request", "run_interrupt_result"]) {
        for (const r of irqRows) {
          if (r.type !== want) continue;
          const key = r.run_id ?? r.id;
          const ts = toMs(r.started_at) || toMs(r.updated_at);
          const prev = stops.get(key);
          if (want === "run_interrupt_request") {
            const human = HUMAN_STOP.has(r.message ?? "");
            if (!prev) stops.set(key, { human, ts, row: r });
            else if (human && (!prev.human || ts < prev.ts)) stops.set(key, { human, ts, row: r });
          } else if (!prev) {
            // a result with no request: t3 only says "interrupted by user"
            stops.set(key, { human: true, ts, row: r });
            irq.resultOnly++;
          }
        }
      }
      for (const s of stops.values()) {
        if (!inWindow(s.ts)) continue;
        if (!s.human) {
          irq.agentRequests++;
          continue;
        }
        if (s.row.type === "run_interrupt_request") irq.humanRequests++;
        const session = sessionOf(s.row.thread_id, s.row.run_id, s.row.pth, null, s.ts);
        interrupts.push({ threadId: s.row.thread_id, nativeId: session.nativeId, provider: session.provider ?? "unknown", ts: s.ts });
      }
      // a run that ended as interrupted with no interrupt item at all
      for (const r of runRows) {
        if (r.status !== "interrupted" || stops.has(r.run_id)) continue;
        const run = runById.get(r.run_id);
        const ts = run?.completedAt ?? run?.requestedAt;
        if (!run || !inWindow(ts)) continue;
        irq.statusOnly++;
        interrupts.push({ threadId: run.threadId, nativeId: sessionOfRun(run).nativeId, provider: run.provider, ts });
      }
      interrupts.sort((a, b) => a.ts - b.ts);
      notes.push(
        `interrupts: ${interrupts.length} in the window, one per run at most (${JSON.stringify(irq)}). a stop is a ` +
          `run_interrupt_request item with the stop button's message ("Interrupt requested" or "Stopped by user"); ` +
          `resultOnly = a run_interrupt_result with no request in the same run; statusOnly = a run with status ` +
          `"interrupted" and no interrupt item. agentRequests = an agent stopped a thread and gave its own reason ` +
          `(t3_thread_interrupt): left out, because the human did not stop it. runs with status "cancelled" are left ` +
          `out too: the store shows server restarts, cancelled questions and queued runs there, with no mark for the human.`,
      );
    } else {
      notes.push("t3: statev2.sqlite is missing or could not be opened; only the legacy store was read.");
    }

    // ---- legacy v1 store ---------------------------------------------------
    if (legacy) {
      ctx.log("t3: reading the legacy store");
      // per-turn model: the turn-start event of the turn's first message. no index on event_type,
      // so this scans the event table once (about 2 s on a 1 gb file).
      const selByMessage = new Map<string, { provider?: string; model?: string; effort?: string }>();
      for (const e of all<{ mid: string | null; provider: string | null; model: string | null; effort: string | null }>(
        legacy, notes, "legacy turn-start events",
        `select json_extract(payload_json,'$.messageId') as mid,
           json_extract(payload_json,'$.modelSelection.instanceId') as provider,
           json_extract(payload_json,'$.modelSelection.model') as model,
           ${effortSql("json_extract(payload_json,'$.modelSelection')")} as effort
         from orchestration_events where event_type = 'thread.turn-start-requested'`,
      )) {
        if (e.mid) selByMessage.set(e.mid, { provider: str(e.provider), model: str(e.model), effort: str(e.effort) });
      }
      const turnRows = all<{
        row_id: number;
        thread_id: string;
        turn_id: string | null;
        state: string | null;
        requested_at: string;
        started_at: string | null;
        completed_at: string | null;
        pending_message_id: string | null;
        th_provider: string | null;
        th_model: string | null;
        th_effort: string | null;
        session_provider: string | null;
      }>(
        legacy, notes, "legacy turns",
        `select t.row_id, t.thread_id, t.turn_id, t.state, t.requested_at, t.started_at, t.completed_at, t.pending_message_id,
           json_extract(th.model_selection_json,'$.instanceId') as th_provider,
           json_extract(th.model_selection_json,'$.model') as th_model,
           ${effortSql("th.model_selection_json")} as th_effort,
           (select s.provider_name from projection_thread_sessions s where s.thread_id = t.thread_id limit 1) as session_provider
         from projection_turns t left join projection_threads th on th.thread_id = t.thread_id`,
      );
      const lg = { turns: 0, modelFromEvent: 0, modelFromThread: 0, overlapSkipped: 0 };
      for (const t of turnRows) {
        const requestedAt = toMs(t.requested_at);
        if (!requestedAt) continue;
        // v1 stopped before v2 started. a turn after the first v2 run would be a double count.
        if (requestedAt >= firstV2RunAt) {
          lg.overlapSkipped++;
          continue;
        }
        const sel = t.pending_message_id ? selByMessage.get(t.pending_message_id) : undefined;
        if (sel?.model) lg.modelFromEvent++;
        else if (t.th_model) lg.modelFromThread++;
        lg.turns++;
        const run: T3Run = {
          id: `legacy:${t.thread_id}:${t.turn_id ?? `row-${t.row_id}`}`,
          threadId: t.thread_id,
          provider: sel?.provider ?? str(t.th_provider) ?? str(t.session_provider) ?? "unknown",
          model: sel?.model ?? str(t.th_model),
          effort: sel?.model ? sel.effort : str(t.th_effort),
          requestedAt,
          startedAt: ms(t.started_at),
          completedAt: ms(t.completed_at),
          // v1 says "error" where v2 says "failed"
          status: t.state === "error" ? "failed" : str(t.state),
        };
        allRuns.push(run);
        if (t.pending_message_id && !runByMessage.has(t.pending_message_id)) runByMessage.set(t.pending_message_id, run);
      }
      if (lg.turns) {
        notes.push(
          `runs: ${lg.turns} runs before the v2 store are v1 turns from state.sqlite (id "legacy:<thread>:<turn>"; ` +
            `${JSON.stringify(lg)}). modelFromEvent = model of that exact turn; modelFromThread = the turn's own event is ` +
            `gone, so the model is the thread's last selected one. v1 kept the turns of deleted threads, so these are included.`,
        );
      }

      // v1 threads that never reached v2. on a fully migrated machine there are none.
      const legacyOnly = new Set<string>();
      const lProjects = new Map<string, { title?: string; root?: string }>();
      for (const p of all<{ project_id: string; title: string | null; workspace_root: string | null }>(
        legacy, notes, "legacy projects", "select project_id, title, workspace_root from projection_projects",
      )) {
        lProjects.set(p.project_id, { title: str(p.title), root: str(p.workspace_root) });
      }
      let legacyThreads = 0;
      for (const t of all<{
        thread_id: string;
        project_id: string | null;
        created_at: string;
        updated_at: string;
        archived_at: string | null;
        deleted_at: string | null;
        worktree_path: string | null;
      }>(
        legacy, notes, "legacy threads",
        "select thread_id, project_id, created_at, updated_at, archived_at, deleted_at, worktree_path from projection_threads",
      )) {
        legacyThreads++;
        if (v2ThreadIds.has(t.thread_id) || t.deleted_at) continue;
        legacyOnly.add(t.thread_id);
        const createdAt = toMs(t.created_at);
        const updatedAt = toMs(t.updated_at) || createdAt;
        cover(createdAt);
        cover(updatedAt);
        if (!inWindow(createdAt)) continue;
        const project = t.project_id ? lProjects.get(t.project_id) : undefined;
        out.threads.push({
          id: t.thread_id,
          createdAt,
          updatedAt,
          project: project?.title,
          projectRoot: project?.root,
          hasWorktree: !!t.worktree_path,
          isChild: false,
          archived: t.archived_at !== null,
        });
      }
      if (legacyOnly.size) {
        for (const m of all<{ message_id: string; thread_id: string; created_at: string; text: string | null; attachments: number | null }>(
          legacy, notes, "legacy user messages",
          `select message_id, thread_id, created_at, text, json_array_length(attachments_json) as attachments
           from projection_thread_messages where role = 'user' and created_at >= ? and created_at < ?`,
          fromIso, toIso,
        )) {
          if (!legacyOnly.has(m.thread_id)) continue;
          const { text } = humanText(m.message_id, m.text, new Map());
          pendingMessages.push({ id: m.message_id, threadId: m.thread_id, runId: null, ts: toMs(m.created_at), text, attachments: m.attachments ?? 0 });
        }
      }
      notes.push(
        `legacy: state.sqlite has ${legacyThreads} v1 threads; ${legacyThreads - legacyOnly.size} are already in the v2 store ` +
          `(or deleted) and are counted once, from v2. ${legacyOnly.size} were added from the legacy store. v1 user messages ` +
          `come from their v2 copies. v1 has no subagent rows.`,
      );
    }
  } finally {
    v2?.close();
    legacy?.close();
  }

  for (const r of allRuns) {
    cover(r.requestedAt);
    cover(r.completedAt);
    if (inWindow(r.requestedAt)) out.runs.push(r);
  }

  // ---- the session of each human message -------------------------------------
  // the run the message started; else the run it was sent into; else the latest run requested in
  // the thread at or before it. v1 turns count as runs here, so this waits for both stores.
  const everyRunById = new Map<string, T3Run>();
  const everyRunByThread = new Map<string, T3Run[]>();
  for (const r of allRuns) {
    everyRunById.set(r.id, r);
    let list = everyRunByThread.get(r.threadId);
    if (!list) everyRunByThread.set(r.threadId, (list = []));
    list.push(r);
  }
  for (const list of everyRunByThread.values()) list.sort((a, b) => a.requestedAt - b.requestedAt);
  // a run is requested a moment after the message that starts it, so "at or before" allows 2 seconds
  const SLACK_MS = 2000;
  const msgHow = { startedRun: 0, sentIntoRun: 0, latestRunBefore: 0, noRun: 0 };
  for (const m of pendingMessages) {
    let run = runByMessage.get(m.id);
    if (run) msgHow.startedRun++;
    else if (m.runId && (run = everyRunById.get(m.runId))) msgHow.sentIntoRun++;
    else {
      for (const r of everyRunByThread.get(m.threadId) ?? []) if (r.requestedAt <= m.ts + SLACK_MS) run = r;
      if (run) msgHow.latestRunBefore++;
      else msgHow.noRun++;
    }
    const pth = run ? runPth.get(run.id) : undefined;
    const nativeId = run ? (pth ? pthInfo.get(pth)?.nativeId : legacyNative.get(`${run.threadId}\n${run.provider}`)) : undefined;
    out.userMessages.push({
      threadId: m.threadId,
      ts: m.ts,
      chars: m.text.length,
      text: m.text,
      provider: run?.provider,
      nativeId,
      attachments: m.attachments,
      ...(m.click && { click: true }),
    });
  }
  if (pendingMessages.length) {
    const inCrosswalk = new Set(out.nativeSessions.map((n) => n.nativeId));
    const withNative = out.userMessages.filter((m) => m.nativeId);
    out.notes.push(
      `userMessages: provider and nativeId are those of the run the message started (run.userMessageId, or the v1 ` +
        `turn's pending message), else of the run it was sent into, else of the latest run requested in the thread ` +
        `up to 2 seconds after it (${JSON.stringify(msgHow)}). nativeId is the native session of that run's provider ` +
        `thread; for a v1 run it is the thread's last resume cursor for that provider, so an older v1 session of the ` +
        `same thread gets the newer id. ${withNative.length} messages have a nativeId, ` +
        `${withNative.filter((m) => !inCrosswalk.has(m.nativeId!)).length} of them with an id that the crosswalk ` +
        `leaves out (a session t3 imported).`,
    );
  }
  out.runs.sort((a, b) => a.requestedAt - b.requestedAt);
  out.threads.sort((a, b) => a.createdAt - b.createdAt);
  out.userMessages.sort((a, b) => a.ts - b.ts);
  turns.sort((a, b) => a.ts - b.ts);
  tools.sort((a, b) => a.ts - b.ts);
  if (covTo) out.coverage = { from: covFrom, to: covTo };
  ctx.log(
    `t3: ${out.threads.length} threads, ${out.runs.length} runs, ${out.subagents.length} subagents, ` +
      `${out.prs.length} prs, ${out.nativeSessions.length} native ids, ${out.userMessages.length} user messages, ` +
      `${turns.length} turns, ${tools.length} tool calls, ${interrupts.length} interrupts`,
  );
  return out;
};

// ---------------------------------------------------------------------------
// cli: bun run src/collect/t3.ts

if (import.meta.main) {
  const home = homedir();
  const started = Date.now();
  const result = await collect({ home, ...yearWindow(2026), log: (m) => console.error(m) });
  const seconds = (Date.now() - started) / 1000;
  console.log(JSON.stringify(summarize(result)));

  const tally = <T>(items: T[], key: (item: T) => string): Record<string, number> => {
    const counts: Record<string, number> = {};
    for (const item of items) {
      const k = key(item);
      counts[k] = (counts[k] ?? 0) + 1;
    }
    return counts;
  };
  const top = (counts: Record<string, number>, n: number) =>
    Object.fromEntries(Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, n));
  const month = (t: number) => {
    const d = new Date(t);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
  };
  const byKey = (counts: Record<string, number>) => Object.fromEntries(Object.entries(counts).sort());

  // most runs executing at the same instant. a run that ends at t does not overlap one that starts at t.
  const edges: [number, number][] = [];
  let sweepRuns = 0;
  for (const r of result.runs) {
    if (!r.startedAt || !r.completedAt || r.completedAt <= r.startedAt) continue;
    if (r.completedAt - r.startedAt > 12 * 3600_000) continue;
    edges.push([r.startedAt, 1], [r.completedAt, -1]);
    sweepRuns++;
  }
  edges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let live = 0;
  let peak = 0;
  let peakAt = 0;
  for (const [t, d] of edges) {
    live += d;
    if (live > peak) {
      peak = live;
      peakAt = t;
    }
  }

  // check the crosswalk against the native stores on this machine
  const claudeFiles = new Set(
    walk(join(home, ".claude", "projects"), (p) => p.endsWith(".jsonl") && !p.includes("/subagents/")).map((p) => basename(p, ".jsonl")),
  );
  const codexDb = openReadOnly(join(home, ".codex", "state_5.sqlite"));
  const codexIds = new Set<string>();
  if (codexDb) {
    try {
      for (const r of codexDb.query("select id from threads").all() as { id: string }[]) codexIds.add(r.id);
    } catch (e) {
      if (isBusy(e)) throw e;
      // a codex store with another schema: leave the set empty
    }
    codexDb.close();
  }
  const claudeIds = result.nativeSessions.filter((n) => n.provider === "claudeAgent");
  const codexNative = result.nativeSessions.filter((n) => n.provider === "codex");

  // counts only: no message text and no command lines are printed
  const turnList = result.turns ?? [];
  const toolList = result.tools ?? [];
  const tokensByProvider: Record<string, { input: number; cacheRead: number; cacheWrite: number; output: number; reasoning: number }> = {};
  for (const t of turnList) {
    const b = (tokensByProvider[t.provider] ??= { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 });
    b.input += t.input ?? 0;
    b.cacheRead += t.cacheRead ?? 0;
    b.cacheWrite += t.cacheWrite ?? 0;
    b.output += t.output ?? 0;
    b.reasoning += t.reasoning ?? 0;
  }

  console.log(
    JSON.stringify(
      {
        seconds,
        threadsPerMonth: byKey(tally(result.threads, (t) => month(t.createdAt))),
        childVsHumanThreads: tally(result.threads, (t) => (t.isChild ? "child" : "human")),
        runsPerMonth: byKey(tally(result.runs, (r) => month(r.requestedAt))),
        runsByProvider: top(tally(result.runs, (r) => r.provider), 20),
        topModelsByRuns: top(tally(result.runs, (r) => r.model ?? "(none)"), 8),
        subagentsByOrigin: tally(result.subagents, (s) => s.origin),
        topModelPairs: top(tally(result.subagents, (s) => `${s.parentModel ?? "?"} -> ${s.childModel ?? "?"}`), 8),
        uniquePrs: result.prs.length,
        crosswalkByProvider: tally(result.nativeSessions, (n) => n.provider),
        crosswalkCheck: {
          claudeIdsWithTranscriptFile: `${claudeIds.filter((n) => claudeFiles.has(n.nativeId)).length} of ${claudeIds.length}`,
          codexIdsInStateDb: `${codexNative.filter((n) => codexIds.has(n.nativeId)).length} of ${codexNative.length}`,
        },
        maxRunsAtOnce: { peak, at: peakAt ? new Date(peakAt).toISOString() : null, runsInSweep: sweepRuns },
        userMessages: {
          total: result.userMessages.length,
          withText: result.userMessages.filter((m) => m.text).length,
          withProvider: result.userMessages.filter((m) => m.provider).length,
          withNativeId: result.userMessages.filter((m) => m.nativeId).length,
          withAttachments: result.userMessages.filter((m) => m.attachments).length,
          byProvider: top(tally(result.userMessages, (m) => m.provider ?? "(none)"), 20),
        },
        turns: {
          total: turnList.length,
          byProvider: top(tally(turnList, (t) => t.provider), 20),
          withNativeId: turnList.filter((t) => t.nativeId).length,
          withTokens: turnList.filter((t) => t.output !== undefined).length,
          withTextWords: turnList.filter((t) => t.textWords !== undefined).length,
          textWords: turnList.reduce((n, t) => n + (t.textWords ?? 0), 0),
          tokensByProvider,
        },
        tools: {
          total: toolList.length,
          byKind: top(tally(toolList, (t) => t.kind), 20),
          byProvider: top(tally(toolList, (t) => t.provider), 20),
          top10Names: top(tally(toolList, (t) => t.name), 10),
          top10McpServers: top(tally(toolList.filter((t) => t.mcpServer), (t) => t.mcpServer!), 10),
          errors: toolList.filter((t) => t.error).length,
          withNativeId: toolList.filter((t) => t.nativeId).length,
          linesAdded: toolList.reduce((n, t) => n + (t.linesAdded ?? 0), 0),
          linesRemoved: toolList.reduce((n, t) => n + (t.linesRemoved ?? 0), 0),
        },
        interrupts: {
          total: (result.interrupts ?? []).length,
          byProvider: tally(result.interrupts ?? [], (i) => i.provider),
          withNativeId: (result.interrupts ?? []).filter((i) => i.nativeId).length,
        },
      },
      null,
      2,
    ),
  );
}
