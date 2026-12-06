// picks the one identity card. each archetype scores 0..1 from the numbers;
// the highest score wins and the second becomes the "streak of" line.
import type { Wrapped } from "../wrapped.ts";

const clamp = (x: number) => Math.max(0, Math.min(1, x));
const fmt = (n: number) => n.toLocaleString("en-US");

/** below this many prompts the scores are noise, so nobody gets judged */
const MIN_PROMPTS = 40;

export function pickArchetype(w: Wrapped): Wrapped["archetype"] {
  if (w.totals.prompts < MIN_PROMPTS) {
    return {
      id: "newcomer",
      name: "The Newcomer",
      line: "Too early for a verdict. The agents are still learning your name.",
      reasons: [`${fmt(w.totals.prompts)} ${w.totals.prompts === 1 ? "prompt" : "prompts"} so far`, `the verdict needs ${MIN_PROMPTS}`],
      runnerUp: null,
    };
  }
  const p = Math.max(1, w.totals.prompts);
  const topModelShare = w.models[0]?.share ?? 0;
  const strongHarnesses = w.harnesses.filter((h) => h.share >= 0.08).length;
  const concurrency = w.totals.wallHours ? w.totals.agentHours / w.totals.wallHours : 1;
  const peak = w.records.peakParallel?.count ?? 1;
  const candidates = [
    {
      id: "conductor",
      name: "The Conductor",
      line: "You do not write the music. You point, and the whole pit plays.",
      score: clamp(w.delegation.spawns / p / 0.25) * 0.5 + clamp((peak - 2) / 8) * 0.3 + clamp((concurrency - 1) / 1.5) * 0.2,
      reasons: [`${fmt(w.delegation.spawns)} agents started by other agents`, `${peak} sessions live at the peak`],
    },
    {
      id: "night-shift",
      name: "The Night Shift",
      line: "The best ideas clock in after everyone else clocks out.",
      score: clamp(w.records.nightShare / 0.3),
      reasons: [`${Math.round(w.records.nightShare * 100)}% of prompts between 10 pm and 5 am`, w.records.latestNight ? `latest prompt at ${w.records.latestNight.time}` : ""],
    },
    {
      id: "dawn-patrol",
      name: "The Dawn Patrol",
      line: "First light, first prompt. The agents were up before the coffee.",
      score: clamp(w.records.morningShare / 0.3),
      reasons: [`${Math.round(w.records.morningShare * 100)}% of prompts before 10 am`],
    },
    {
      id: "polyglot",
      name: "The Polyglot",
      line: "Loyal to no lab. You speak every model's dialect.",
      score: clamp((strongHarnesses - 1) / 2) * 0.6 + clamp((w.modelCount - 3) / 10) * 0.4,
      reasons: [`${w.harnesses.length} harnesses`, `${w.modelCount} different models`],
    },
    {
      id: "loyalist",
      name: "The Loyalist",
      line: "You found the one, and you never looked back.",
      score: clamp((topModelShare - 0.7) / 0.25) * (strongHarnesses <= 1 ? 1 : 0.5),
      reasons: [`${Math.round(topModelShare * 100)}% of responses from ${w.models[0]?.label ?? "one model"}`],
    },
    {
      id: "marathoner",
      name: "The Marathoner",
      line: "Other people take days off. You take a different project.",
      score: clamp((w.records.longestStreak?.days ?? 0) / 60) * 0.6 + clamp(w.totals.activeDays / 300) * 0.4,
      reasons: [`${w.records.longestStreak?.days ?? 0} day streak`, `${w.totals.activeDays} active days`],
    },
    {
      id: "novelist",
      name: "The Novelist",
      line: "Why say it in ten words when a full chapter is available?",
      score: clamp((w.voice.avgWords - 40) / 120),
      reasons: [`${w.voice.avgWords} words in the average prompt`, `${fmt(w.voice.words)} words typed`],
    },
    {
      id: "sniper",
      name: "The Sniper",
      line: "Few words. One shot. The agents do the rest.",
      score: clamp((14 - w.voice.medianWords) / 10) * 0.6 + clamp(w.tools.perPrompt / 40) * 0.4,
      reasons: [`${w.voice.medianWords} words in the median prompt`, `${w.tools.perPrompt} tool calls per prompt`],
    },
    {
      id: "shipper",
      name: "The Shipper",
      line: "Talk is cheap. You measure the year in merged diffs.",
      score: clamp(w.code.prs / 200) * 0.6 + clamp(w.code.commits / 1500) * 0.4,
      reasons: [`${fmt(w.code.prs)} pull requests`, `${fmt(w.code.commits)} commits`],
    },
    {
      id: "backseat-driver",
      name: "The Backseat Driver",
      line: "You let the agent drive. You also grab the wheel a lot.",
      score: clamp(w.chaos.perHundredPrompts / 12),
      reasons: [`${fmt(w.chaos.interrupts)} interruptions`, `${w.chaos.perHundredPrompts} per 100 prompts`],
    },
  ].sort((a, b) => b.score - a.score);

  const best = candidates[0]!;
  const second = candidates[1];
  return {
    id: best.id,
    name: best.name,
    line: best.line,
    reasons: best.reasons.filter(Boolean),
    runnerUp: second && second.score > 0.35 ? second.name : null,
  };
}
