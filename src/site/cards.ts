// the story: one function per card. each returns the inner html of a 1080 x 1920 card.
import type { Wrapped } from "../wrapped.ts";
import { HARNESS_COLOR, clock, dotYear, flows, inkFor, months, river, yearRing } from "./charts.ts";

export interface Card {
  id: string;
  ground: "paper" | "ink" | "orange" | "blue" | "yellow" | "pink" | "green";
  label: string;
  html: (w: Wrapped, view: { showNames: boolean }) => string;
  /** leave the card out when the data has nothing to say */
  when?: (w: Wrapped) => boolean;
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const int = (n: number) => Math.round(n).toLocaleString("en-US");
const pct = (x: number) => (x > 0 && x < 0.01 ? "<1%" : `${Math.round(x * 100)}%`);
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const day = (iso: string) => {
  const [, m, d] = iso.split("-").map(Number);
  return `${MONTHS[m! - 1]} ${d}`;
};
const hour = (h: number) => (h === 0 ? "12 AM" : h === 12 ? "NOON" : h < 12 ? `${h} AM` : `${h - 12} PM`);
const clockTime = (t: string) => {
  const [h, m] = t.split(":").map(Number);
  return `${h! % 12 === 0 ? 12 : h! % 12}:${String(m).padStart(2, "0")} ${h! < 12 ? "AM" : "PM"}`;
};

/** 21400000000 -> ["21.4", "billion"] */
function big(n: number): [string, string] {
  if (n >= 1e12) return [(n / 1e12).toFixed(1), "trillion"];
  if (n >= 1e9) return [(n / 1e9).toFixed(1), "billion"];
  if (n >= 1e6) return [(n / 1e6).toFixed(n >= 1e8 ? 0 : 1), "million"];
  return [int(n), ""];
}
const short = (n: number) => {
  const [a, u] = big(n);
  return u ? `${a.replace(/\.0$/, "")}${u[0]!.toUpperCase()}` : n >= 10_000 ? `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1).replace(/\.0$/, "")}K` : a;
};

/** a number that counts up when the card opens */
const count = (n: number, decimals = 0) => `<span data-count="${n}" data-dec="${decimals}">${decimals ? n.toFixed(decimals) : int(n)}</span>`;
const i = (n: number) => `style="--i:${n}"`;
/** 1 -> "1 prompt", 12 -> "12 prompts" */
const some = (n: number, one: string, many = `${one}s`) => `${int(n)} ${n === 1 ? one : many}`;
/** below this many prompts a card about habits or hours has nothing true to say */
const ENOUGH = 10;

// a stand-in name keeps its letter on the same line
const LETTERS = "ABCDEFGHIJKLMNOP";
const KIND: Record<string, string> = { shell: "shell", read: "reading", edit: "editing", search: "searching", mcp: "mcp", agent: "agents", web: "web", skill: "skills", plan: "planning", other: "other" };
const projectName = (name: string, index: number, show: boolean) => (show ? esc(name) : `Project&nbsp;${LETTERS[index]}`);
const MACHINE: Record<string, string> = { darwin: "Mac", linux: "Linux", win32: "PC" };
// a host name such as ramis-macbook-pro stays on one line and shrinks to fit: it must not break at its hyphens
const machineName = (m: { name: string; platform: string }, index: number, show: boolean) => (show ? esc(m.name).replace(/-/g, "&#8209;").replace(/ /g, "&nbsp;") : `${MACHINE[m.platform] ?? "Machine"}&nbsp;${LETTERS[index]}`);
/** the machines that did some work, largest first */
const fleet = (w: Wrapped) => (w.machines ?? []).filter((m) => m.tokens > 0 || m.prompts > 0);

function rank(rows: { name: string; value: string; share: number; color?: string }[], start = 0): string {
  const max = Math.max(...rows.map((r) => r.share), 0.0001);
  return rows
    .map(
      (r, k) => `<div class="rank r ${k === 0 ? "first" : ""}" ${i(start + k)}>
        <div class="no">${String(k + 1).padStart(2, "0")}</div><div class="nm" ${k === 0 ? 'data-fit="190"' : ""}>${r.name}</div><div class="val">${r.value}</div>
        <div class="bar widen" style="--i:${start + k};width:${Math.max(1.5, (r.share / max) * 100)}%;${r.color ? `--c:${r.color}` : ""}"></div>
      </div>`,
    )
    .join("");
}

function lanes(n: number): string {
  const shown = Math.min(n, 14);
  let out = "";
  for (let k = 0; k < shown; k++) {
    // a fixed scatter, so the card looks the same every time
    const left = ((k * 37) % 23) * 1.6;
    const width = 46 + ((k * 53) % 31);
    out += `<div class="widen" style="--i:${k * 0.6};height:30px;margin-bottom:12px;margin-left:${left}%;width:${Math.min(100 - left, width)}%;background:${k % 3 === 1 ? "var(--a)" : k % 3 === 2 ? "var(--b)" : "var(--fg)"}"></div>`;
  }
  return out;
}

export const CARDS: Card[] = [
  {
    id: "cover",
    ground: "ink",
    label: "start",
    html: (w) => {
      const last = Math.round((w.meta.dataThrough - new Date(w.meta.year, 0, 1).getTime()) / 86_400_000);
      const legend = w.harnesses
        .slice(0, 5)
        .map((h) => `<span style="display:inline-flex;align-items:center;gap:10px;margin-right:26px"><i style="width:18px;height:18px;background:${HARNESS_COLOR[h.id] ?? "var(--fg)"};display:inline-block"></i>${esc(h.name)}</span>`)
        .join("");
      return `
      <div class="kicker r" ${i(0)}><b>your year in agents</b></div>
      <div class="gap s"></div>
      <div class="pop" style="--i:1;position:relative;width:912px;height:912px">
        ${yearRing(w.days.prompts, w.days.topHarness, { size: 912, inner: 262, len: 176, lastDay: last, animate: true })}
        <div style="position:absolute;inset:0;display:grid;place-items:center"><div class="mega" style="font-size:236px;text-shadow:7px 7px 0 var(--b)">${w.meta.year}</div></div>
      </div>
      <div class="note r" style="--i:${3};text-transform:uppercase;letter-spacing:.08em">one tick per day &nbsp;/&nbsp; ${legend}</div>
      <div class="grow"></div>
      <div class="say r" ${i(4)}>One human. <em>${w.harnesses.length} harness${w.harnesses.length === 1 ? "" : "es"}.</em> ${some(w.modelCount, "model")}. Here is what you made them do.</div>`;
    },
  },
  {
    id: "prompts",
    ground: "orange",
    label: "the asks",
    html: (w) => {
      const perDay = Math.round(w.totals.prompts / Math.max(1, w.totals.activeDays));
      const b = w.records.busiestDay;
      return `
      <div class="kicker r" ${i(0)}><b>the asks</b></div>
      <div class="gap l"></div>
      <div class="say r" ${i(1)}>This year you asked for something</div>
      <div class="gap"></div>
      <div class="mega r" data-fit="400" ${i(2)}>${count(w.totals.prompts)}</div>
      <div class="gap"></div>
      <div class="unit r" ${i(3)}>${w.totals.prompts === 1 ? "time" : "times"}</div>
      <div class="grow"></div>
      <div class="r" ${i(4)}>${months(w.days.prompts, w.meta.year, { width: 912, height: 420 })}</div>
      <div class="gap"></div>
      <div class="say s r" ${i(5)}>${
        w.totals.activeDays <= 1
          ? `All of it on <em>one day</em>${b ? `: ${day(b.date)}` : ""}.`
          : `That is <em>${some(perDay, "prompt")}</em> on each of your ${int(w.totals.activeDays)} active days.${b ? ` On ${day(b.date)} you sent <em>${int(b.prompts)}</em>.` : ""}`
      }</div>`;
    },
  },
  {
    id: "tokens",
    ground: "ink",
    label: "the appetite",
    when: (w) => w.totals.tokens.total > 0,
    html: (w) => {
      const t = w.totals.tokens;
      const [num, unit] = big(t.total);
      const parts = [
        { name: "cache reads", n: t.cacheRead, c: "var(--fg)" },
        { name: "cache writes", n: t.cacheWrite, c: "var(--grey)" },
        { name: "fresh input", n: t.input, c: "var(--b)" },
        { name: "output", n: t.output, c: "var(--a)" },
      ].filter((p) => p.n > 0);
      const novels = Math.round(w.totals.wordsFromAgents / 90_000);
      return `
      <div class="kicker r" ${i(0)}><b>the appetite</b></div>
      <div class="gap l"></div>
      <div class="say r" ${i(1)}>Your agents chewed through</div>
      <div class="gap"></div>
      <div class="mega r" data-fit="400" ${i(2)}>${count(Number(num.replace(/,/g, "")), unit ? 1 : 0)}</div>
      <div class="gap"></div>
      <div class="unit r" ${i(3)}>${unit} tokens</div>
      <div class="grow"></div>
      <div class="r" style="--i:${4};display:flex;height:120px;gap:6px">
        ${parts.map((p) => `<div class="widen" style="flex:${((p.n / t.total) * 1000).toFixed(2)} 0 16px;background:${p.c}"></div>`).join("")}
      </div>
      <div class="gap s"></div>
      <div class="r note" style="--i:${5};display:grid;grid-template-columns:1fr 1fr;gap:10px 30px;opacity:1;text-transform:uppercase;letter-spacing:.06em">
        ${parts.map((p) => `<div style="display:flex;align-items:center;gap:12px"><i style="width:20px;height:20px;background:${p.c};display:inline-block"></i>${p.name} <span style="opacity:.6;margin-left:auto">${pct(p.n / t.total)}</span></div>`).join("")}
      </div>
      <div class="gap"></div>
      <div class="say s r" ${i(6)}>Almost all of it was reading. What they wrote back, code and commands included, is roughly <em>${short(w.totals.wordsFromAgents)} words</em>${novels >= 2 ? `: about ${int(novels)} novels` : ""}.</div>`;
    },
  },
  {
    id: "harnesses",
    ground: "paper",
    label: "the stable",
    html: (w) => `
      <div class="kicker r" ${i(0)}><b>the stable</b></div>
      <div class="gap"></div>
      <div class="say r" ${i(1)}>Your top harness</div>
      <div class="gap"></div>
      ${rank(w.harnesses.slice(0, 5).map((h) => ({ name: esc(h.name), value: `${pct(h.share)} &nbsp;/&nbsp; ${short(h.prompts)} prompts`, share: h.share, color: HARNESS_COLOR[h.id] })), 2)}
      <div class="grow"></div>
      <div class="say s r" ${i(8)}>${w.harnesses.length > 1 ? `You opened <em>${some(w.totals.sessions, "session")}</em> across ${w.harnesses.length} harnesses.` : `You opened <em>${some(w.totals.sessions, "session")}</em> this year.`}</div>`,
  },
  {
    id: "models",
    ground: "blue",
    label: "the favorite",
    when: (w) => w.models.length > 0,
    html: (w) => `
      <div class="kicker r" ${i(0)}><b>the favorite</b></div>
      <div class="gap"></div>
      <div class="say r" ${i(1)}>Your top model</div>
      <div class="gap"></div>
      ${rank(w.models.slice(0, 5).map((m) => ({ name: esc(m.label), value: `${pct(m.share)} of output`, share: m.share })), 2)}
      <div class="grow"></div>
      <div class="say s r" ${i(8)}>${w.modelCount === 1 ? "<em>One model</em> did all the work this year." : `<em>${w.modelCount} different models</em> worked for you this year.`} ${esc(w.models[0]!.label)} alone wrote ${short(w.models[0]!.outputTokens)} tokens.</div>`,
  },
  {
    id: "eras",
    ground: "ink",
    label: "the eras",
    when: (w) => w.eras.series.length > 1 && w.eras.weeks.length > 3,
    html: (w) => {
      const inks = inkFor(w.eras.series);
      return `
      <div class="kicker r" ${i(0)}><b>the eras</b></div>
      <div class="gap s"></div>
      <div class="head s r" ${i(1)}>Every model<br>had its season</div>
      <div class="gap s"></div>
      <div class="r" ${i(2)}>${river(w.eras.weeks, w.eras.series, { width: 912, height: 1130 })}</div>
      <div class="gap s"></div>
      <div class="note r" style="--i:${3};display:flex;flex-wrap:wrap;gap:10px 26px;opacity:1;text-transform:uppercase;letter-spacing:.05em">
        ${w.eras.series.map((s, k) => `<span style="display:inline-flex;align-items:center;gap:10px"><i style="width:20px;height:20px;background:${inks[k]};display:inline-block"></i>${esc(s.label)}</span>`).join("")}
      </div>
      <div class="grow"></div>
      <div class="note r" ${i(4)}>wider = more tokens written that week. the year runs top to bottom.</div>`;
    },
  },
  {
    id: "projects",
    ground: "yellow",
    label: "the obsessions",
    when: (w) => w.projects.length > 0,
    html: (w, v) => `
      <div class="kicker r" ${i(0)}><b>the obsessions</b></div>
      <div class="gap"></div>
      <div class="say r" ${i(1)}>Where it all went</div>
      <div class="gap"></div>
      ${rank(w.projects.slice(0, 5).map((p, k) => ({ name: projectName(p.name, k, v.showNames), value: `${pct(p.share)} &nbsp;/&nbsp; ${some(p.sessions, "session")}`, share: p.share })), 2)}
      <div class="grow"></div>
      <div class="say s r" ${i(8)}>${w.projectCount === 1 ? "You worked in <em>one project</em>. It got all of you." : `You worked in <em>${int(w.projectCount)} projects</em>. One of them got ${pct(w.projects[0]!.share)} of you.`}</div>
      ${v.showNames ? "" : `<div class="gap s"></div><div class="note r" ${i(9)}>names are hidden. press N to show them.</div>`}`,
  },
  {
    id: "machines",
    ground: "green",
    label: "the fleet",
    when: (w) => fleet(w).length > 1,
    html: (w, v) => {
      const all = fleet(w);
      const top = all[0]!;
      const remote = all.filter((m) => m.prompts === 0).length;
      return `
      <div class="kicker r" ${i(0)}><b>the fleet</b></div>
      <div class="gap l"></div>
      <div class="say r" ${i(1)}>Your agents ran on</div>
      <div class="gap s"></div>
      <div class="mega r" data-fit="330" ${i(2)}>${count(all.length)}</div>
      <div class="gap s"></div>
      <div class="unit r" ${i(3)}>machines</div>
      <div class="grow"></div>
      ${rank(all.slice(0, 4).map((m, k) => ({ name: machineName(m, k, v.showNames), value: pct(m.share), share: m.share })), 4)}
      <div class="gap"></div>
      <div class="say s r" ${i(9)}>${top.share >= 0.995 ? "One of them did almost all of the work." : `One of them burned <em>${pct(top.share)}</em> of the tokens.`}${remote ? ` ${remote === 1 ? "One" : int(remote)} never heard you type: only agents worked there.` : ""}</div>
      <div class="gap s"></div>
      <div class="note r" ${i(10)}>the bars show each machine's share of the tokens.${v.showNames ? "" : " names are hidden. press N to show them."}</div>`;
    },
  },
  {
    id: "clock",
    ground: "pink",
    label: "the hours",
    when: (w) => w.totals.prompts >= ENOUGH,
    html: (w) => {
      const r = w.records;
      const line = r.nightShare >= 0.25 ? "You are a night creature." : r.morningShare >= 0.25 ? "You start before the sun." : r.peakHour >= 12 && r.peakHour < 18 ? "You are an afternoon engine." : r.peakHour >= 18 ? "You come alive after dinner." : "You do your best asking before lunch.";
      return `
      <div class="kicker r" ${i(0)}><b>the hours</b></div>
      <div class="gap s"></div>
      <div class="r" style="--i:1;position:relative;width:912px;height:912px">
        ${clock(w.hours, { size: 912, inner: 190, len: 168 })}
        <div style="position:absolute;inset:0;display:grid;place-items:center;text-align:center"><div><div class="note" style="opacity:1;text-transform:uppercase;letter-spacing:.1em">peak</div><div class="head" style="font-size:118px">${hour(r.peakHour)}</div></div></div>
      </div>
      <div class="gap s"></div>
      <div class="say r" ${i(2)}><em>${line}</em></div>
      <div class="grow"></div>
      <div class="say s r" ${i(3)}>${pct(r.nightShare)} of your prompts came between 10 PM and 5 AM.${r.latestNight ? ` The latest one of the year: <em>${clockTime(r.latestNight.time)}</em> on ${day(r.latestNight.date)}.` : ""}</div>
      <div class="gap s"></div>
      <div class="r" ${i(4)}><span class="tag">${pct(r.weekendShare)} on weekends</span></div>`;
    },
  },
  {
    id: "days",
    ground: "paper",
    label: "the calendar",
    html: (w) => {
      const last = Math.round((w.meta.dataThrough - new Date(w.meta.year, 0, 1).getTime()) / 86_400_000);
      const s = w.records.longestStreak;
      const b = w.records.busiestDay;
      return `
      <div class="kicker r" ${i(0)}><b>the calendar</b></div>
      <div class="gap"></div>
      <div class="row r" ${i(1)}><div class="mega m">${count(w.totals.activeDays)}</div><div class="unit">${w.totals.activeDays === 1 ? "day" : "days"}<br>on</div></div>
      <div class="gap l"></div>
      <div class="r" ${i(2)}>${dotYear(w.days.prompts, w.meta.year, { width: 912, lastDay: last })}</div>
      <div class="gap s"></div>
      <div class="note r" ${i(3)}>one dot per day. bigger dot, busier day.</div>
      <div class="grow"></div>
      <div class="stats r" ${i(4)}>
        <div><div class="n">${s ? s.days : 0} ${s?.days === 1 ? "day" : "days"}</div><div class="l">longest streak${s ? `<br>${day(s.from)} to ${day(s.to)}` : ""}</div></div>
        <div><div class="n acc">${b ? day(b.date) : "none"}</div><div class="l">busiest day${b ? `<br>${int(b.prompts)} prompts` : ""}</div></div>
      </div>`;
    },
  },
  {
    id: "parallel",
    ground: "blue",
    label: "the multiplier",
    when: (w) => (w.records.peakParallel?.count ?? 0) > 1,
    html: (w) => {
      const p = w.records.peakParallel!;
      const ratio = w.totals.wallHours ? w.totals.agentHours / w.totals.wallHours : 1;
      return `
      <div class="kicker r" ${i(0)}><b>the multiplier</b></div>
      <div class="gap l"></div>
      <div class="say r" ${i(1)}>At your peak, on ${day(p.date)}, you had</div>
      <div class="gap"></div>
      <div class="row r" ${i(2)}><div class="mega">${count(p.count)}</div><div class="unit">sessions<br>live at<br>once</div></div>
      <div class="gap l"></div>
      <div class="r" ${i(3)}>${lanes(p.count)}</div>
      <div class="grow"></div>
      <div class="say s r" ${i(5)}>Your agents logged <em>${some(w.totals.agentHours, "hour")}</em>. The clock only saw ${int(w.totals.wallHours)}.${ratio >= 1.1 ? ` That is ${ratio.toFixed(1)} sessions busy for every hour that passed.` : ""}</div>`;
    },
  },
  {
    id: "delegation",
    ground: "ink",
    label: "the org chart",
    when: (w) => w.delegation.spawns > 0,
    html: (w) => `
      <div class="kicker r" ${i(0)}><b>the org chart</b></div>
      <div class="gap"></div>
      <div class="say r" ${i(1)}>Your agents did not work alone. They started</div>
      <div class="gap"></div>
      <div class="row r" ${i(2)}><div class="mega m" data-fit="300">${count(w.delegation.spawns)}</div></div>
      <div class="gap s"></div>
      <div class="unit r" ${i(3)}>${w.delegation.spawns === 1 ? "agent of its own" : "agents of their own"}</div>
      <div class="gap"></div>
      <div class="r" ${i(4)}>${flows(w.delegation.pairs, { width: 912, height: 640 })}</div>
      <div class="note r" style="--i:${5};display:flex;justify-content:space-between;text-transform:uppercase;letter-spacing:.08em"><span>who asked</span><span>who got the job</span></div>
      <div class="grow"></div>
      <div class="say s r" ${i(6)}>${w.delegation.crossVendor > 0 ? `<em>${int(w.delegation.crossVendor)} of ${w.delegation.spawns === 1 ? "that job" : "those jobs"}</em> went to a model from a rival lab.` : w.delegation.spawns === 1 ? "That job stayed inside one lab." : "Every one of those jobs stayed inside one lab."}</div>`,
  },
  {
    id: "tools",
    ground: "green",
    label: "the toolbox",
    when: (w) => w.tools.total > 0,
    html: (w) => {
      const sizes = [150, 128, 108, 92, 80, 70, 62, 56, 50, 46, 42, 40];
      const all = w.tools.byKind.filter((k) => k.n > 0);
      const kinds = all.slice(0, 4);
      const rest = all.slice(4).reduce((a, k) => a + k.n, 0);
      if (rest > 0) kinds.push({ name: "other", n: rest });
      return `
      <div class="kicker r" ${i(0)}><b>the toolbox</b></div>
      <div class="gap l"></div>
      <div class="mega l r" data-fit="300" ${i(1)}>${count(w.tools.total)}</div>
      <div class="gap"></div>
      <div class="unit r" ${i(2)}>${w.tools.total === 1 ? "tool call" : "tool calls"}</div>
      <div class="gap"></div>
      <div class="say s r" ${i(3)}>For every prompt you sent, your agents reached for a tool <em>${w.tools.perPrompt} times</em>.</div>
      <div class="gap l"></div>
      <div class="r" style="--i:${4};display:flex;height:64px;gap:5px">${kinds.map((k, n) => `<div class="widen" style="flex:${((k.n / w.tools.total) * 1000).toFixed(2)} 0 10px;background:${n === 0 ? "var(--fg)" : n === 1 ? "var(--a)" : n === 2 ? "var(--b)" : "var(--soft)"};${n > 2 ? "border:3px solid var(--fg)" : ""}"></div>`).join("")}</div>
      <div class="gap s"></div>
      <div class="note r" style="--i:${4};opacity:1;text-transform:uppercase;letter-spacing:.06em">${kinds.slice(0, 5).map((k) => `${KIND[k.name] ?? k.name} ${pct(k.n / w.tools.total)}`).join(" &nbsp;/&nbsp; ")}</div>
      <div class="grow"></div>
      <div class="note r" style="--i:${4};text-transform:uppercase;letter-spacing:.08em;opacity:1">most-run commands &nbsp;/&nbsp; ${int(w.tools.shellTotal)} shell calls</div>
      <div class="gap s"></div>
      <div class="chips r" ${i(5)}>
        ${w.tools.shell.slice(0, 10).map((s, k) => `<span class="chip ${k === 0 ? "f" : k === 1 ? "a" : ""}" style="--s:${sizes[k]}px">${esc(s.name)}<small>${short(s.n)}</small></span>`).join("")}
      </div>`;
    },
  },
  {
    id: "voice",
    ground: "paper",
    label: "your voice",
    when: (w) => w.voice.words > 0 && w.voice.topWords.length >= 3,
    html: (w) => {
      const [num, unit] = big(w.voice.words);
      const sizes = [128, 108, 92, 80, 72, 64, 58, 54, 50, 46, 44, 42, 40, 38];
      return `
      <div class="kicker r" ${i(0)}><b>your voice</b></div>
      <div class="gap l"></div>
      <div class="say r" ${i(1)}>You typed</div>
      <div class="gap s"></div>
      <div class="mega m r" data-fit="300" ${i(2)}>${count(Number(num.replace(/,/g, "")), unit ? 1 : 0)}</div>
      <div class="gap"></div>
      <div class="unit r" ${i(3)}>${unit} words</div>
      <div class="gap"></div>
      <div class="say s r" ${i(4)}>Your average prompt ran <em>${int(w.voice.avgWords)} words</em>. Half of them were ${int(w.voice.medianWords)} words or fewer.</div>
      <div class="grow"></div>
      <div class="note r" style="--i:${5};text-transform:uppercase;letter-spacing:.08em;opacity:1">the words you lean on</div>
      <div class="gap s"></div>
      <div class="r" style="--i:${6};display:flex;flex-wrap:wrap;gap:6px 26px;align-items:baseline">
        ${w.voice.topWords.slice(0, 14).map((t, k) => `<span style="font:900 ${sizes[k]}px/.92 var(--display);text-transform:uppercase;${k === 0 ? "color:var(--a)" : k === 3 ? "color:var(--b)" : ""}">${esc(t.name)}</span>`).join("")}
      </div>`;
    },
  },
  {
    id: "habits",
    ground: "pink",
    label: "the habits",
    when: (w) => w.totals.prompts >= ENOUGH,
    html: (w) => {
      const v = w.voice;
      const fav = v.favorites.slice(0, 5);
      const manners = v.please + v.thanks;
      const [verdict, after] = manners > v.swears * 3 ? ["Polite to the machines", "They will remember that."] : v.swears > manners ? ["More heat than manners", "The agents took it well."] : ["Firm but fair", "No notes from the agents."];
      return `
      <div class="kicker r" ${i(0)}><b>the habits</b></div>
      <div class="gap"></div>
      ${
        fav.length
          ? `<div class="say r" ${i(1)}>Your greatest hits</div><div class="gap"></div>
        ${fav.map((f, k) => `<div class="r" style="--i:${2 + k};display:flex;align-items:baseline;justify-content:space-between;border-top:3px solid var(--fg);padding:16px 0 10px"><span style="font:900 ${k === 0 ? 150 : 96}px/.88 var(--display);text-transform:uppercase;${k === 0 ? "text-shadow:6px 6px 0 var(--b)" : ""}">&ldquo;${esc(f.name)}&rdquo;</span><span style="font:500 30px var(--mono)">&times;${int(f.n)}</span></div>`).join("")}`
          : `<div class="say r" ${i(1)}>How you talk to them</div><div class="gap l"></div><div class="head r" style="--i:2;text-shadow:6px 6px 0 var(--b)">${verdict}</div>`
      }
      <div class="grow"></div>
      <div class="stats r" ${i(8)}>
        <div><div class="n">${short(v.please)}</div><div class="l">times you said please</div></div>
        <div><div class="n">${short(v.thanks)}</div><div class="l">thank-yous</div></div>
        <div><div class="n">${short(v.questions)}</div><div class="l">prompts that were questions</div></div>
        <div><div class="n acc">${short(v.swears)}</div><div class="l">swear words typed</div></div>
      </div>
      <div class="gap"></div>
      <div class="say s r" ${i(9)}>${fav.length ? `${verdict}. ${after}` : after}</div>`;
    },
  },
  {
    id: "receipts",
    ground: "orange",
    label: "the receipts",
    when: (w) => w.code.edits > 0 || w.code.commits > 0,
    html: (w) => {
      const c = w.code;
      const cells = [
        { n: short(c.prs), l: "pull requests" },
        { n: short(c.commits), l: "commits" },
        { n: `+${short(c.linesAdded)}`, l: "lines written" },
        { n: `-${short(c.linesRemoved)}`, l: "lines removed" },
        { n: short(c.filesEdited), l: "different files changed" },
        { n: short(c.edits), l: "edits in total" },
      ];
      return `
      <div class="kicker r" ${i(0)}><b>the receipts</b></div>
      <div class="gap l"></div>
      <div class="head r" ${i(1)}>It was not<br>all talk</div>
      <div class="gap l"></div>
      <div class="stats r" ${i(2)}>${cells.map((x) => `<div><div class="n">${x.n}</div><div class="l">${x.l}</div></div>`).join("")}</div>
      <div class="grow"></div>
      <div class="dots r" style="--i:${4};height:180px;-webkit-mask-image:linear-gradient(90deg,#000,transparent);mask-image:linear-gradient(90deg,#000,transparent)"></div>
      <div class="gap"></div>
      <div class="say s r" ${i(5)}>${c.linesAdded > 0 ? `For every line removed, your agents wrote <em>${(c.linesAdded / Math.max(1, c.linesRemoved)).toFixed(1)}</em>.` : "Counted from the commands and edits your agents ran."}</div>`;
    },
  },
  {
    id: "override",
    ground: "yellow",
    label: "the override",
    when: (w) => w.chaos.interrupts > 0,
    html: (w) => {
      const t = w.records.longestTurn;
      const s = w.records.longestSession;
      return `
      <div class="kicker r" ${i(0)}><b>the override</b></div>
      <div class="gap l"></div>
      <div class="say r" ${i(1)}>You grabbed the wheel and hit stop</div>
      <div class="gap"></div>
      <div class="mega r" data-fit="400" ${i(2)}>${count(w.chaos.interrupts)}</div>
      <div class="gap"></div>
      <div class="unit r" ${i(3)}>${w.chaos.interrupts === 1 ? "time" : "times"}</div>
      <div class="gap"></div>
      <div class="say s r" ${i(4)}>That is <em>${w.chaos.perHundredPrompts} stops</em> for every 100 prompts.</div>
      <div class="grow"></div>
      <div class="stats r" ${i(5)}>
        <div><div class="n">${t ? `${t.minutes >= 90 ? (t.minutes / 60).toFixed(1) + " hr" : t.minutes + " min"}` : "none"}</div><div class="l">longest single turn you let run${t?.model ? `<br>${esc(t.model)}` : ""}</div></div>
        <div><div class="n acc">${s ? `${s.hours} hr` : "none"}</div><div class="l">longest unbroken stretch${s ? `<br>${esc(s.harness)}, ${day(s.date)}` : ""}</div></div>
      </div>`;
    },
  },
  {
    id: "control",
    ground: "blue",
    label: "mission control",
    when: (w) => w.t3.found && w.t3.threads > 0,
    html: (w) => {
      const t = w.t3;
      const cells = [
        { n: short(t.threads), l: "threads" },
        { n: short(t.runs), l: "agent runs" },
        { n: String(t.peakRuns), l: "runs going at the same moment" },
        { n: short(t.worktrees), l: "threads in their own worktree" },
        { n: short(t.prs), l: "pull requests linked" },
        { n: short(t.scheduleRuns), l: "runs that started on a schedule" },
      ];
      return `
      <div class="kicker r" ${i(0)}><b>mission control</b></div>
      <div class="gap l"></div>
      <div class="head r" ${i(1)}>One desk.<br>Every lab.</div>
      <div class="gap"></div>
      <div class="say s r" ${i(2)}><em>${pct(t.promptShare)} of your prompts</em> went through T3 Code, the app that drives the other harnesses.</div>
      <div class="gap l"></div>
      <div class="stats r" ${i(3)}>${cells.map((x) => `<div><div class="n">${x.n}</div><div class="l">${x.l}</div></div>`).join("")}</div>
      <div class="grow"></div>
      <div class="chips r" ${i(5)}>${t.providers.slice(0, 5).map((p, k) => `<span class="chip ${k === 0 ? "a" : ""}" style="--s:${k === 0 ? 84 : 62}px">${esc(p.name)}<small>${short(p.n)} runs</small></span>`).join("")}</div>`;
    },
  },
  {
    id: "verdict",
    ground: "ink",
    label: "the verdict",
    html: (w) => {
      const a = w.archetype;
      return `
      <div class="kicker r" ${i(0)}><b>the verdict</b></div>
      <div class="gap l"></div>
      <div class="say r" ${i(1)}>In ${w.meta.year}, you were</div>
      <div class="grow"></div>
      <div class="mega fit pop" data-fit="250" style="--i:${4};white-space:normal;line-height:.84">${esc(a.name)}</div>
      <div class="gap l"></div>
      <div class="say r" ${i(7)}>${esc(a.line)}</div>
      <div class="grow"></div>
      <div class="r" style="--i:${9};display:flex;flex-wrap:wrap;gap:14px">
        ${a.reasons.map((x) => `<span class="tag">${esc(x)}</span>`).join("")}
        ${a.runnerUp ? `<span class="tag fill">with a streak of ${esc(a.runnerUp.replace(/^The /, "the "))}</span>` : ""}
      </div>`;
    },
  },
  {
    id: "summary",
    ground: "paper",
    label: "the year",
    html: (w, v) => {
      const last = Math.round((w.meta.dataThrough - new Date(w.meta.year, 0, 1).getTime()) / 86_400_000);
      const [tn, tu] = big(w.totals.tokens.total);
      const cells = [
        { n: short(w.totals.prompts), l: "prompts" },
        { n: tu ? `${tn}${tu[0]!.toUpperCase()}` : tn, l: "tokens" },
        { n: String(w.totals.activeDays), l: "active days" },
        { n: String(w.records.peakParallel?.count ?? 1), l: "sessions at once, at peak" },
        // a zero says nothing on the card people share: show a number that is true and not empty
        w.delegation.spawns > 0 ? { n: short(w.delegation.spawns), l: "agents started by agents" } : { n: short(w.totals.sessions), l: w.totals.sessions === 1 ? "session" : "sessions" },
        w.code.prs > 0 ? { n: short(w.code.prs), l: "pull requests" } : w.code.commits > 0 ? { n: short(w.code.commits), l: "commits" } : { n: short(w.modelCount), l: w.modelCount === 1 ? "model" : "models" },
      ];
      const line = (k: string, val: string) => `<div style="display:flex;justify-content:space-between;align-items:baseline;border-top:3px solid var(--fg);padding:14px 0 10px"><span style="font:500 24px var(--mono);letter-spacing:.08em;text-transform:uppercase">${k}</span><span style="font:900 64px/.9 var(--display);text-transform:uppercase;text-align:right">${val}</span></div>`;
      return `
      <div class="r" style="--i:0;display:flex;gap:36px;align-items:center">
        <div style="position:relative;width:430px;height:430px;flex:none;margin-left:-20px">
          ${yearRing(w.days.prompts, w.days.topHarness, { size: 430, inner: 118, len: 84, lastDay: last })}
          <div style="position:absolute;inset:0;display:grid;place-items:center"><div class="head" style="font-size:96px">${w.meta.year}</div></div>
        </div>
        <div style="min-width:0"><div class="note" style="opacity:1;text-transform:uppercase;letter-spacing:.1em">my year in agents</div><div class="gap s"></div><div class="head s" data-fit="120" style="text-shadow:5px 5px 0 var(--a);line-height:.86">${esc(w.archetype.name)}</div></div>
      </div>
      <div class="gap"></div>
      <div class="stats r" ${i(1)}>${cells.map((x) => `<div><div class="n">${x.n}</div><div class="l">${x.l}</div></div>`).join("")}</div>
      <div class="gap"></div>
      <div class="r" ${i(2)}>
        ${line("top harness", esc(w.harnesses[0]?.name ?? "none"))}
        ${w.models[0] ? line("top model", esc(w.models[0].label)) : ""}
        ${w.projects[0] ? line("top project", projectName(w.projects[0].name, 0, v.showNames)) : ""}
        ${line("peak hour", hour(w.records.peakHour))}
        <div style="border-top:3px solid var(--fg)"></div>
      </div>
      <div class="grow"></div>
      <div class="note r" style="--i:${3};opacity:1;text-transform:uppercase;letter-spacing:.08em">built on my own machine. nothing was uploaded.</div>`;
    },
  },
];

/** the whole story when the year has no prompts: say so, show where it looked, and what to try */
export const EMPTY: Card = {
  id: "empty",
  ground: "paper",
  label: "nothing yet",
  html: (w) => {
    const y = w.meta.year;
    const monthOf = (ts: number) => `${MONTHS[new Date(ts).getMonth()]} ${new Date(ts).getFullYear()}`;
    const span = (c: { from: number; to: number }) => (monthOf(c.from) === monthOf(c.to) ? monthOf(c.from) : `${monthOf(c.from)} to ${monthOf(c.to)}`);
    const found = w.meta.sources.filter((s) => s.found);
    // the newest other year that a store on this machine still holds
    const years = new Set<number>();
    for (const s of found) {
      if (!s.coverage) continue;
      for (let k = new Date(s.coverage.from).getFullYear(); k <= new Date(s.coverage.to).getFullYear(); k++) if (k !== y) years.add(k);
    }
    const other = years.size ? Math.max(...years) : null;
    const rows = w.meta.sources
      .map((s) => {
        const status = !s.found ? "not found" : s.coverage ? span(s.coverage) : "found, no history";
        return `<div style="display:flex;justify-content:space-between;align-items:baseline;gap:24px;border-top:3px solid var(--fg);padding:13px 0 9px;${s.found ? "" : "opacity:.45"}"><span style="font:900 46px/.9 var(--display);text-transform:uppercase">${esc(s.name)}</span><span style="font:500 24px var(--mono);letter-spacing:.06em;text-transform:uppercase;text-align:right">${status}</span></div>`;
      })
      .join("");
    const next = other
      ? `Your history on this machine is from <em>${other}</em>. Run it again with:`
      : found.length
        ? `The stores are here, but they hold nothing from ${y}. See the story with sample data:`
        : `No agent harness has history here. See the story with sample data:`;
    return `
      <div class="kicker r" ${i(0)}><b>nothing yet</b></div>
      <div class="gap l"></div>
      <div class="head r" style="--i:1;text-shadow:6px 6px 0 var(--a)">Nothing<br>to wrap<br>yet</div>
      <div class="gap"></div>
      <div class="say s r" ${i(2)}>Agent Wrapped found <em>no prompts from ${y}</em> on this machine.</div>
      <div class="grow"></div>
      <div class="gap"></div>
      <div class="note r" style="--i:${3};text-transform:uppercase;letter-spacing:.08em;opacity:1">where it looked</div>
      <div class="gap s"></div>
      <div class="r" ${i(4)}>${rows}<div style="border-top:3px solid var(--fg)"></div></div>
      <div class="gap"></div>
      <div class="say s r" ${i(5)}>${next}</div>
      <div class="gap s"></div>
      <div class="r" ${i(6)}><span class="tag fill" style="text-transform:none;font-size:30px;padding:10px 22px">--${other ? `year ${other}` : "demo"}</span></div>`;
  },
};
