// folds t3 code's records into the native results, so the aggregator sees one clean set.
//
// t3 drives other harnesses, so the same work can sit in two stores. the rules:
// - prompts of a session that t3 started come from t3 (what the human typed, no wrappers).
//   the native copy of those prompts is dropped.
// - model turns, tool calls and interruptions come from the native store while it still has
//   the session. when the native store pruned it, t3's copy fills the hole.
// - a t3 session that the native store no longer knows still counts as a session.
import type { CollectResult, Harness, T3Result } from "../types.ts";

export function harnessOfProvider(provider: string | undefined): Harness | null {
  const p = (provider ?? "").toLowerCase();
  if (p.includes("claude")) return "claude-code";
  if (p.includes("codex")) return "codex";
  if (p.includes("cursor")) return "cursor";
  if (p.includes("devin")) return "devin";
  if (p.includes("antigravity")) return "antigravity";
  if (p.includes("opencode")) return "opencode";
  if (p.includes("gemini")) return "gemini-cli";
  return null;
}

export interface Merged {
  results: CollectResult[];
  /** native session ids that t3 started */
  owned: Set<string>;
  /** session id -> t3 thread id, for project names */
  threadOf: Map<string, string>;
  stats: { promptsFromT3: number; nativePromptsReplaced: number; turnsFromT3: number; toolsFromT3: number; sessionsFromT3: number };
}

export function mergeT3(input: CollectResult[], t3: T3Result | null): Merged {
  const stats = { promptsFromT3: 0, nativePromptsReplaced: 0, turnsFromT3: 0, toolsFromT3: 0, sessionsFromT3: 0 };
  const owned = new Set<string>();
  const threadOf = new Map<string, string>();
  if (!t3?.found) return { results: input, owned, threadOf, stats };

  const results = input.map((r) => ({ ...r, sessions: [...r.sessions], prompts: [...r.prompts], responses: [...r.responses], tools: [...r.tools], interrupts: [...r.interrupts] }));
  const byHarness = new Map(results.map((r) => [r.harness, r]));
  const bucket = (h: Harness) => {
    let r = byHarness.get(h);
    if (!r) {
      r = { harness: h, found: true, sessions: [], prompts: [], responses: [], tools: [], spawns: [], interrupts: [], prs: [], notes: [] };
      byHarness.set(h, r);
      results.push(r);
    }
    return r;
  };

  for (const n of t3.nativeSessions) {
    owned.add(n.nativeId);
    threadOf.set(n.nativeId, n.threadId);
  }
  // sessions the native stores still hold, and whether they still hold model turns for them
  const nativeSessions = new Set<string>();
  const nativeHasTurns = new Set<string>();
  for (const r of results) {
    for (const s of r.sessions) nativeSessions.add(s.id);
    for (const x of r.responses) nativeHasTurns.add(x.sessionId);
  }
  const sessionId = (nativeId: string | undefined, threadId: string) => {
    const id = nativeId ?? `t3:${threadId}`;
    threadOf.set(id, threadId);
    return id;
  };

  // prompts: t3 is the source for the sessions it started
  const hasText = (m: { text?: string; digest?: unknown }) => typeof m.text === "string" || !!m.digest;
  const t3HasText = t3.userMessages.some(hasText);
  if (t3HasText) {
    for (const r of results) {
      const before = r.prompts.length;
      r.prompts = r.prompts.filter((p) => !owned.has(p.sessionId));
      stats.nativePromptsReplaced += before - r.prompts.length;
    }
    for (const m of t3.userMessages) {
      const h = harnessOfProvider(m.provider);
      if (!h || !hasText(m)) continue;
      bucket(h).prompts.push({ harness: h, sessionId: sessionId(m.nativeId, m.threadId), ts: m.ts, text: m.text ?? "", digest: m.digest, attachments: m.attachments, click: m.click });
      if (!m.click) stats.promptsFromT3++;
    }
  }

  // turns, tools and interruptions: fill only what the native store lost
  const lost = (nativeId: string | undefined) => !nativeId || !nativeHasTurns.has(nativeId);
  for (const t of t3.turns ?? []) {
    const h = harnessOfProvider(t.provider);
    if (!h || !lost(t.nativeId)) continue;
    bucket(h).responses.push({ harness: h, sessionId: sessionId(t.nativeId, t.threadId), ts: t.ts, model: t.model, effort: t.effort, input: t.input, output: t.output, cacheRead: t.cacheRead, cacheWrite: t.cacheWrite, reasoning: t.reasoning, durationMs: t.durationMs, textWords: t.textWords });
    stats.turnsFromT3++;
  }
  for (const t of t3.tools ?? []) {
    const h = harnessOfProvider(t.provider);
    if (!h || !lost(t.nativeId)) continue;
    bucket(h).tools.push({ harness: h, sessionId: sessionId(t.nativeId, t.threadId), ts: t.ts, name: t.name, kind: t.kind, command: t.command, shell: t.shell, mcpServer: t.mcpServer, skill: t.skill, filePath: t.filePath, linesAdded: t.linesAdded, linesRemoved: t.linesRemoved, error: t.error });
    stats.toolsFromT3++;
  }
  for (const x of t3.interrupts ?? []) {
    const h = harnessOfProvider(x.provider);
    if (!h || !lost(x.nativeId)) continue;
    bucket(h).interrupts.push({ harness: h, sessionId: sessionId(x.nativeId, x.threadId), ts: x.ts });
  }

  // sessions that only t3 still knows
  const threads = new Map(t3.threads.map((t) => [t.id, t]));
  for (const n of t3.nativeSessions) {
    if (nativeSessions.has(n.nativeId)) continue;
    const h = harnessOfProvider(n.provider);
    const thread = threads.get(n.threadId);
    if (!h || !thread) continue;
    bucket(h).sessions.push({ harness: h, id: n.nativeId, startedAt: thread.createdAt, endedAt: thread.updatedAt, cwd: thread.projectRoot, isSubagent: thread.isChild });
    stats.sessionsFromT3++;
  }
  return { results, owned, threadOf, stats };
}
