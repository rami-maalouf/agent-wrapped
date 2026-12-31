// the page shell: shows one card at a time, scales it to the window, moves between cards, saves a card as an image.
// the cards themselves come from deck.js, which draws them from the data with the helpers of kit.js.
import { domToPng } from "modern-screenshot";
import type { Wrapped } from "../wrapped.ts";
import "./kit.js";
import "./deck.js";

interface Screen {
  id: string;
  title: string;
  method: string;
  render: (d: Wrapped, o: { names: boolean }) => string;
}
interface Deck {
  id: string;
  css: string;
  screens: Screen[];
}

const W = 1080;
const H = 1920;

const wrapped = JSON.parse(document.getElementById("data")!.textContent!) as Wrapped;
// machines and stores that could not be read
const problems = wrapped.meta.problems ?? [];
const deck = (window as unknown as { AW_ALTS: Deck[] }).AW_ALTS[0]!;
document.head.appendChild(Object.assign(document.createElement("style"), { textContent: deck.css }));

// a year with no prompts gets one card that says so, not a story of zeros
const EMPTY: Screen = {
  id: "empty",
  title: "No prompts",
  method: "",
  render: (d) => `<div class="empty"><b>${d.meta.year}</b>No prompts to an agent ${d.machines ? "on these machines" : "on this machine"} in ${d.meta.year}. Run the tool with --demo to see the cards with sample data.</div>`,
};
const cards: Screen[] = wrapped.totals.prompts === 0 || !wrapped.lab ? [EMPTY] : deck.screens;
const solo = cards.length === 1;

const state = {
  index: Math.max(0, cards.findIndex((c) => c.id === location.hash.slice(1))),
  // real names, unless the person hid them in this browser
  showNames: !readFlag("agent-wrapped-hide-names"),
};

function readFlag(key: string): boolean {
  try {
    return localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}
function writeFlag(key: string, on: boolean) {
  try {
    localStorage.setItem(key, on ? "1" : "0");
  } catch {
    // private windows have no storage; the toggle still works for this visit
  }
}

const app = document.getElementById("app")!;
app.innerHTML = `
  <div class="stage"><div class="bars"></div><div class="scaler"></div></div>
  <button class="side prev" style="left:calc(50% - var(--half) - 84px)" aria-label="previous card">&larr;</button>
  <button class="side next" style="left:calc(50% + var(--half) + 28px)" aria-label="next card">&rarr;</button>
  <div class="hint">arrows to move &nbsp;/&nbsp; S to save &nbsp;/&nbsp; N to hide names</div>
  <div class="dock"><button class="names"></button><button class="save">save card</button><button class="saveall">save all</button><button class="about">the numbers</button></div>
  <div class="sheet" hidden></div>`;
const stage = app.querySelector<HTMLElement>(".stage")!;
const scaler = app.querySelector<HTMLElement>(".scaler")!;
const bars = app.querySelector<HTMLElement>(".bars")!;
const prevBtn = app.querySelector<HTMLButtonElement>(".prev")!;
const nextBtn = app.querySelector<HTMLButtonElement>(".next")!;
const hint = app.querySelector<HTMLElement>(".hint")!;
const namesBtn = app.querySelector<HTMLButtonElement>(".names")!;
// one card: nothing to move between, nothing to share
app.classList.toggle("solo", solo);

function layout() {
  const room = innerWidth <= 720 ? 86 : 104;
  const s = Math.min((innerWidth - (innerWidth <= 720 ? 0 : 24)) / W, (innerHeight - room) / H);
  scaler.style.transform = `scale(${s})`;
  stage.style.width = `${W * s}px`;
  stage.style.height = `${H * s}px`;
  stage.style.margin = `14px 0 ${innerWidth <= 720 ? 10 : 16}px`;
  document.documentElement.style.setProperty("--half", `${(W * s) / 2}px`);
}

function cardHtml(card: Screen): string {
  let inner: string;
  try {
    inner = card.render(wrapped, { names: state.showNames });
  } catch (err) {
    console.error(err);
    inner = `<div class="empty"><b>${card.title}</b>This card could not be drawn from the data.</div>`;
  }
  return `<section class="aw-card aw-${deck.id}" data-screen="${card.id}">${inner}</section>`;
}

function render() {
  const card = cards[state.index]!;
  scaler.innerHTML = cardHtml(card);
  bars.innerHTML = cards.map((_, k) => `<i class="${k < state.index ? "done" : k === state.index ? "now" : ""}"></i>`).join("");
  prevBtn.disabled = state.index === 0;
  nextBtn.disabled = state.index === cards.length - 1;
  namesBtn.textContent = state.showNames ? "hide names" : "show names";
  hint.innerHTML = `arrows to move &nbsp;/&nbsp; S to save &nbsp;/&nbsp; N to ${state.showNames ? "hide" : "show"} names`;
  namesBtn.classList.toggle("on", !state.showNames);
  history.replaceState(null, "", `#${card.id}`);
}

function go(delta: number) {
  const next = Math.max(0, Math.min(cards.length - 1, state.index + delta));
  if (next === state.index) return;
  state.index = next;
  render();
}

function toast(text: string) {
  const t = document.createElement("div");
  t.className = "toast";
  t.textContent = text;
  document.body.append(t);
  setTimeout(() => t.remove(), 1800);
}

async function png(index: number): Promise<string> {
  // draw a copy off screen at full size, so the image never depends on the window
  const holder = document.createElement("div");
  holder.style.cssText = `position:fixed;left:-99999px;top:0;width:${W}px;height:${H}px`;
  holder.innerHTML = cardHtml(cards[index]!);
  document.body.append(holder);
  await document.fonts.ready;
  try {
    return await domToPng(holder.firstElementChild as HTMLElement, { width: W, height: H, scale: 1 });
  } finally {
    holder.remove();
  }
}

function download(url: string, name: string) {
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
}
const fileName = (k: number) => `agent-wrapped-${wrapped.meta.year}-${String(k + 1).padStart(2, "0")}-${cards[k]!.id}.png`;

async function save() {
  toast("saving card");
  download(await png(state.index), fileName(state.index));
}
async function saveAll() {
  for (let k = 0; k < cards.length; k++) {
    toast(`saving ${k + 1} of ${cards.length}`);
    download(await png(k), fileName(k));
    await new Promise((r) => setTimeout(r, 250));
  }
}
function toggleNames() {
  state.showNames = !state.showNames;
  writeFlag("agent-wrapped-hide-names", !state.showNames);
  render();
}

// how the numbers were counted: this card, the words, the sources and their dates
const sheet = app.querySelector<HTMLElement>(".sheet")!;
function about() {
  const d = (ts: number) => new Date(ts).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
  const esc = (t: string) => t.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!);
  const card = cards[state.index]!;
  const sources = wrapped.meta.sources
    .map((s) => `<div class="src"><h3>${esc(s.name)} <small>${s.found ? (s.coverage ? `data from ${d(s.coverage.from)} to ${d(s.coverage.to)}` : "found") : wrapped.machines ? "not found on any machine" : "not found on this machine"}</small></h3>${s.notes.length ? `<ul>${s.notes.map((n) => `<li>${esc(n)}</li>`).join("")}</ul>` : ""}</div>`)
    .join("");
  const fleet = wrapped.machines ?? [];
  const share = (x: number) => (x > 0 && x < 0.01 ? "<1%" : `${Math.round(x * 100)}%`);
  const machines = fleet.map((m) => `<div class="src"><h3>${esc(m.name)} <small>${m.prompts.toLocaleString("en-US")} prompts, ${share(m.share)} of the tokens</small></h3></div>`).join("");
  sheet.innerHTML = `<div class="paper"><button class="x" aria-label="close">close</button>
    ${problems.length ? `<h2>Not counted</h2><p>The tool could not read these, so the numbers on the cards are too low.</p>${problems.map((p) => `<div class="src"><h3>${esc(p.name)} <small>${esc(p.why)}</small></h3></div>`).join("")}` : ""}
    ${card.method ? `<h2>This card: ${esc(card.title)}</h2><p>${esc(card.method)}</p>` : ""}
    <h2>The numbers</h2>
    <p>Everything on these cards was counted on ${fleet.length > 1 ? `your ${fleet.length} machines` : "this machine"}, from the history files that each harness keeps. ${fleet.length > 1 ? "Nothing was sent to any service." : "Nothing was uploaded."} The page is one file and it makes no network calls.${wrapped.meta.demo ? " This page shows invented sample data." : ""}</p>
    <dl>
      <dt>Prompt</dt><dd>One message that the human typed. Tool results, injected context, messages between agents and clicks on an answer that an agent offered do not count. A prompt of more than 2,000 words counts as a prompt, but its words do not count as typed.</dd>
      <dt>Session</dt><dd>A conversation in which the human typed one prompt or more. Script runs and sessions that an agent started are not sessions here, but their tokens and tool calls are counted.</dd>
      <dt>Tokens</dt><dd>Fresh input, cache writes, cache reads and output, added up as each harness recorded them. Cache reads are most of the total: an agent reads the same context again on each step.</dd>
      <dt>Dollar value</dt><dd>An estimate of the tokens at public API list prices. It is a lower bound for that price list and it is not your bill: a subscription costs a fixed amount.</dd>
      <dt>Sessions live at once</dt><dd>A session is live while its events are at most five minutes apart. The peak is the most sessions live at the same moment.</dd>
      <dt>Coverage</dt><dd>A harness that deletes old history gives a smaller number than the true one. The dates below show what each store still holds.</dd>
    </dl>
    ${machines ? `<h2>Machines</h2><p>Each machine counted its own history and sent only counts, names, single words and prompts of four words or fewer to the machine that built this page. A session that two machines hold is counted once.</p>${machines}` : ""}
    ${sources ? `<h2>Sources</h2>${sources}` : ""}
  </div>`;
  sheet.hidden = false;
}
sheet.addEventListener("click", (e) => {
  const t = e.target as HTMLElement;
  if (t === sheet || t.classList.contains("x")) sheet.hidden = true;
});
const aboutBtn = app.querySelector<HTMLButtonElement>(".about")!;
aboutBtn.onclick = about;
// a machine or a store that is missing makes every number too low: say it where the person looks
if (problems.length) {
  aboutBtn.textContent = `${problems.length} not counted`;
  aboutBtn.classList.add("warn");
}
prevBtn.onclick = () => go(-1);
nextBtn.onclick = () => go(1);
namesBtn.onclick = toggleNames;
app.querySelector<HTMLButtonElement>(".save")!.onclick = save;
app.querySelector<HTMLButtonElement>(".saveall")!.onclick = saveAll;
stage.addEventListener("click", (e) => {
  const box = stage.getBoundingClientRect();
  go(e.clientX - box.left < box.width * 0.3 ? -1 : 1);
});
document.addEventListener("keydown", (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (!sheet.hidden) {
    if (e.key === "Escape") sheet.hidden = true;
    return;
  }
  if (e.key === "ArrowRight" || e.key === " ") go(1);
  else if (e.key === "ArrowLeft") go(-1);
  else if (solo) return;
  else if (e.key.toLowerCase() === "s") void save();
  else if (e.key.toLowerCase() === "n") toggleNames();
});
addEventListener("resize", layout);

// for tools that take pictures of the page: window.agentWrapped.png(i) gives a data url
(window as any).agentWrapped = { png, count: cards.length, ids: cards.map((c) => c.id) };

layout();
document.fonts.ready.then(() => render());
