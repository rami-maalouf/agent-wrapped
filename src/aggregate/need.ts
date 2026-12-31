// picks the one thing you need to do, for the share card.
// each habit has two numbers: `usual` is what most people do, `lot` is where it gets out of hand.
// the score is how far you are from one to the other: 0 at usual, 1 at a lot, and more after that.
// the habit with the highest score wins, so habits with different units can be compared.
import type { Wrapped } from "../wrapped.ts";

const fmt = (n: number) => n.toLocaleString("en-US");
const pct = (x: number) => `${Math.round(x * 100)}%`;
const many = (n: number, one: string) => `${fmt(n)} ${one}${n === 1 ? "" : "s"}`;

/** below this many prompts the scores are noise, so nobody gets judged */
const MIN_PROMPTS = 40;
/** below this many days since the first prompt, a share of days says nothing */
const MIN_DAYS = 30;

export interface Habit {
  id: string;
  /** reads after "you need to" */
  name: string;
  value: number;
  usual: number;
  lot: number;
  /** the numbers behind the verdict */
  line: string;
}

export function habits(w: Wrapped): Habit[] {
  const p = Math.max(1, w.totals.prompts);
  const days = Math.max(1, w.totals.activeDays);
  const streak = w.records.longestStreak?.days ?? 0;
  // count from the first prompt, so a person who started in october is judged fairly
  const first = w.days.prompts.findIndex((n) => n > 0);
  const today = Math.floor((w.meta.generatedAt - new Date(w.meta.year, 0, 1).getTime()) / 86_400_000) + 1;
  const span = first < 0 ? 0 : Math.min(w.days.prompts.length, Math.max(1, today)) - first;
  const tools = w.harnesses.filter((h) => h.share >= 0.05).length;
  const top = w.models[0];
  const commits = w.code.commits / days;

  return [
    {
      // usual: every weekday. a lot: less than one day off a week
      id: "outside",
      name: "Go outside more",
      value: span >= MIN_DAYS ? Math.min(1, w.totals.activeDays / span) : 0,
      usual: 5 / 7,
      lot: 6 / 7,
      line: `${many(w.totals.activeDays, "active day")}. ${fmt(streak)} of them in a row.`,
    },
    {
      // usual: 17% of commits were made at night before agents (karyotakis 2025).
      // a lot: 7 of 24 hours, the share of a person who never sleeps
      id: "sleep",
      name: "Go to sleep",
      value: w.records.nightShare,
      usual: 0.17,
      lot: 7 / 24,
      line: `${pct(w.records.nightShare)} of your prompts came between 10 PM and 5 AM.`,
    },
    {
      // usual: an 8 hour day that starts at 9. a lot: one that starts at 7
      id: "sleep-in",
      name: "Sleep in",
      value: w.records.morningShare,
      usual: 1 / 8,
      lot: 3 / 8,
      line: `${pct(w.records.morningShare)} of your prompts came between 5 and 10 AM.`,
    },
    {
      // a lot: one new agent for every four prompts
      id: "names",
      name: "Learn their names",
      value: w.delegation.spawns / p,
      usual: 0.08,
      lot: 0.25,
      line: `Your agents started ${many(w.delegation.spawns, "more agent")}.`,
    },
    {
      // usual: one or two tools (stack overflow survey 2026: 54% of people)
      id: "pick-one",
      name: "Pick one",
      value: tools,
      usual: 2,
      lot: 4,
      line: `${many(tools, "coding agent")} in real use, and ${many(w.modelCount, "model")}.`,
    },
    {
      id: "try-models",
      name: "Try other models",
      value: top?.share ?? 0,
      usual: 0.6,
      lot: 0.9,
      line: `${top?.label ?? "One model"} wrote ${pct(top?.share ?? 0)} of everything.`,
    },
    {
      id: "point",
      name: "Get to the point",
      value: w.voice.avgWords,
      usual: 60,
      lot: 150,
      line: `Your average prompt is ${many(w.voice.avgWords, "word")} long.`,
    },
    {
      // fewer words is more of this habit, so the two numbers run down
      id: "words",
      name: "Use your words",
      value: w.voice.medianWords,
      usual: 12,
      lot: 5,
      line: `Half of your prompts are ${many(w.voice.medianWords, "word")} or fewer.`,
    },
    {
      // usual: 6.5 commits a day, a senior developer. a lot: 18, the top 1% (gitclear)
      id: "main",
      name: "Leave main alone",
      value: commits,
      usual: 6.5,
      lot: 18,
      line: `${many(w.code.commits, "commit")}. That is ${Math.round(commits)} every active day.`,
    },
    {
      // new claude code users stop 5% of turns, experienced ones 9% (anthropic, 2026)
      id: "finish",
      name: "Let them finish",
      value: w.chaos.perHundredPrompts,
      usual: 5,
      lot: 12,
      line: `You stopped your agents ${many(w.chaos.interrupts, "time")}.`,
    },
  ];
}

export const score = (h: Habit) => (h.value - h.usual) / (h.lot - h.usual);

export function pickNeed(w: Wrapped): Wrapped["need"] {
  if (w.totals.prompts < MIN_PROMPTS) {
    return { id: "more", name: "Prompt more", line: `${many(w.totals.prompts, "prompt")} so far. The verdict needs ${MIN_PROMPTS}.`, score: 0, runnerUp: null };
  }
  const [best, second] = habits(w).sort((a, b) => score(b) - score(a));
  // every habit is at or under the usual number
  if (score(best!) <= 0) return { id: "nothing", name: "Change nothing", line: "Every habit is normal. It is a little suspicious.", score: 0, runnerUp: null };
  return { id: best!.id, name: best!.name, line: best!.line, score: Math.round(score(best!) * 100) / 100, runnerUp: score(second!) > 0 ? second!.name : null };
}
