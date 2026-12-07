// the page shell: shows one card at a time, scales it to the window, moves between cards, saves a card as an image.
import { domToPng } from "modern-screenshot";
import type { Wrapped } from "../wrapped.ts";
import { CARDS, EMPTY, type Card } from "./cards.ts";
import { LOGO } from "./charts.ts";

const W = 1080;
const H = 1920;
const BRAND = "Agent Wrapped";

const wrapped = JSON.parse(document.getElementById("data")!.textContent!) as Wrapped;
// a year with no prompts gets one card that says so, not a story of zeros
const cards: Card[] = wrapped.totals.prompts === 0 ? [EMPTY] : CARDS.filter((c) => !c.when || c.when(wrapped));
const solo = cards.length === 1;
const GROUND: Record<string, string> = { paper: "#efe7d6", ink: "#3a3226", orange: "#ff4f1a", blue: "#2440f5", yellow: "#ffc928", pink: "#ff7ab8", green: "#0a9d7a" };

const state = {
  index: Math.max(0, cards.findIndex((c) => c.id === location.hash.slice(1))),
  showNames: readFlag("agent-wrapped-names"),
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

// paper grain, drawn once on a canvas so it also shows in saved images
function grain(): string {
  const c = document.createElement("canvas");
  c.width = c.height = 320;
  const g = c.getContext("2d")!;
  const img = g.createImageData(320, 320);
  let seed = 11;
  for (let p = 0; p < img.data.length; p += 4) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    const v = 150 + ((seed >> 8) % 106);
    img.data[p] = img.data[p + 1] = img.data[p + 2] = v;
    img.data[p + 3] = 255;
  }
  g.putImageData(img, 0, 0);
  return c.toDataURL("image/png");
}

const app = document.getElementById("app")!;
app.innerHTML = `
  <div class="glow"></div>
  <div class="stage"><div class="bars"></div><div class="scaler"></div></div>
  <button class="side prev" style="left:calc(50% - var(--half) - 84px)" aria-label="previous card">&larr;</button>
  <button class="side next" style="left:calc(50% + var(--half) + 28px)" aria-label="next card">&rarr;</button>
  <div class="hint">arrows to move &nbsp;/&nbsp; S to save &nbsp;/&nbsp; N for names</div>
  <div class="dock"><button class="names"></button><button class="save">save card</button><button class="saveall">save all</button><button class="about">the numbers</button></div>
  <div class="sheet" hidden></div>`;
const stage = app.querySelector<HTMLElement>(".stage")!;
const scaler = app.querySelector<HTMLElement>(".scaler")!;
const bars = app.querySelector<HTMLElement>(".bars")!;
const glow = app.querySelector<HTMLElement>(".glow")!;
const prevBtn = app.querySelector<HTMLButtonElement>(".prev")!;
const nextBtn = app.querySelector<HTMLButtonElement>(".next")!;
const namesBtn = app.querySelector<HTMLButtonElement>(".names")!;
document.documentElement.style.setProperty("--grain", `url(${grain()})`);
// one card: nothing to move between, nothing to share
app.classList.toggle("solo", solo);

function layout() {
  const room = innerWidth <= 720 ? 70 : 96;
  const s = Math.min(innerWidth / W, (innerHeight - room) / H);
  scaler.style.transform = `scale(${s})`;
  stage.style.width = `${W * s}px`;
  stage.style.height = `${H * s}px`;
  stage.style.marginBottom = `${innerWidth <= 720 ? 44 : 30}px`;
  document.documentElement.style.setProperty("--half", `${(W * s) / 2}px`);
}

function cardHtml(card: Card, n: number): string {
  return `<section class="card g-${card.ground}" data-id="${card.id}">
    <i class="crop tl"></i><i class="crop tr"></i><i class="crop bl"></i><i class="crop br"></i>
    <div class="chrome top"><span class="brand">${LOGO}${BRAND} ${wrapped.meta.year}</span><span>${String(n + 1).padStart(2, "0")} / ${String(cards.length).padStart(2, "0")}</span></div>
    ${card.html(wrapped, { showNames: state.showNames })}
    <div class="chrome bot"><span>${card.label}</span><span>${wrapped.meta.demo ? "sample data" : "your year in agents"}</span></div>
  </section>`;
}

// shrink a line of big type until it fits its box
function fit(root: HTMLElement) {
  for (const el of root.querySelectorAll<HTMLElement>("[data-fit]")) {
    let size = Number(el.dataset.fit);
    el.style.fontSize = `${size}px`;
    const box = el.parentElement!.clientWidth - (el.classList.contains("nm") ? 0 : 12);
    const wide = () => {
      if (getComputedStyle(el).whiteSpace !== "nowrap") {
        // wrapped text: no single word may overflow, and no more than three lines
        return el.scrollWidth > el.clientWidth + 1 || el.clientHeight > size * 0.9 * 3.2;
      }
      return el.scrollWidth > Math.min(box, el.clientWidth || box) + 1;
    };
    let guard = 0;
    while (wide() && size > 40 && guard++ < 60) {
      size *= 0.94;
      el.style.fontSize = `${size}px`;
    }
  }
}

function countUp(root: HTMLElement) {
  for (const el of root.querySelectorAll<HTMLElement>("[data-count]")) {
    const to = Number(el.dataset.count);
    const dec = Number(el.dataset.dec ?? 0);
    const show = (v: number) => (el.textContent = dec ? v.toFixed(dec) : Math.round(v).toLocaleString("en-US"));
    const started = performance.now() + 250;
    const step = (now: number) => {
      const t = Math.max(0, Math.min(1, (now - started) / 1500));
      show(to * (1 - Math.pow(1 - t, 4)));
      if (t < 1 && el.isConnected && !el.closest(".still")) requestAnimationFrame(step);
      else show(to);
    };
    requestAnimationFrame(step);
  }
}

function render(animate = true) {
  const card = cards[state.index]!;
  scaler.innerHTML = cardHtml(card, state.index);
  const el = scaler.firstElementChild as HTMLElement;
  if (!animate) el.classList.add("still");
  fit(el);
  if (animate) countUp(el);
  bars.innerHTML = cards.map((_, k) => `<i class="${k < state.index ? "done" : k === state.index ? "now" : ""}"></i>`).join("");
  glow.style.background = `radial-gradient(closest-side, ${GROUND[card.ground]}, transparent)`;
  prevBtn.disabled = state.index === 0;
  nextBtn.disabled = state.index === cards.length - 1;
  namesBtn.textContent = state.showNames ? "names on" : "names off";
  namesBtn.classList.toggle("on", state.showNames);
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
  // draw a still copy off screen at full size, so the image never depends on the window
  const holder = document.createElement("div");
  holder.style.cssText = `position:fixed;left:-99999px;top:0;width:${W}px;height:${H}px`;
  holder.innerHTML = cardHtml(cards[index]!, index);
  document.body.append(holder);
  const el = holder.firstElementChild as HTMLElement;
  el.classList.add("still");
  el.style.position = "relative";
  el.style.width = `${W}px`;
  el.style.height = `${H}px`;
  fit(el);
  await document.fonts.ready;
  try {
    return await domToPng(el, { width: W, height: H, scale: 1 });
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
  writeFlag("agent-wrapped-names", state.showNames);
  render(false);
}

// how the numbers were counted: sources, date coverage and caveats
const sheet = app.querySelector<HTMLElement>(".sheet")!;
function about() {
  const d = (ts: number) => new Date(ts).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
  const esc = (t: string) => t.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!);
  const sources = wrapped.meta.sources
    .map((s) => `<div class="src"><h3>${esc(s.name)} <small>${s.found ? (s.coverage ? `data from ${d(s.coverage.from)} to ${d(s.coverage.to)}` : "found") : wrapped.machines ? "not found on any machine" : "not found on this machine"}</small></h3>${s.notes.length ? `<ul>${s.notes.map((n) => `<li>${esc(n)}</li>`).join("")}</ul>` : ""}</div>`)
    .join("");
  const fleet = wrapped.machines ?? [];
  const share = (x: number) => (x > 0 && x < 0.01 ? "<1%" : `${Math.round(x * 100)}%`);
  const machines = fleet.map((m) => `<div class="src"><h3>${esc(m.name)} <small>${m.prompts.toLocaleString("en-US")} prompts, ${share(m.share)} of the tokens</small></h3></div>`).join("");
  sheet.innerHTML = `<div class="paper"><button class="x" aria-label="close">close</button>
    <h2>The numbers</h2>
    <p>Everything on these cards was counted on ${fleet.length > 1 ? `your ${fleet.length} machines` : "this machine"}, from the history files that each harness keeps. ${fleet.length > 1 ? "Nothing was sent to any service." : "Nothing was uploaded."} The page is one file and it makes no network calls.</p>
    <dl>
      <dt>Prompt</dt><dd>One message that the human typed. Tool results, injected context and messages between agents do not count. A prompt of more than 2,000 words counts as a prompt, but its words do not count as typed.</dd>
      <dt>Session</dt><dd>A conversation in which the human typed one prompt or more. Script runs and sessions that an agent started are not sessions here, but their tokens and tool calls are counted.</dd>
      <dt>Tokens</dt><dd>Fresh input, cache writes, cache reads and output, added up as each harness recorded them. Cache reads are most of the total: an agent reads the same context again on each step.</dd>
      <dt>Sessions live at once</dt><dd>A session is live while its events are at most five minutes apart. The peak is the most sessions live at the same moment.</dd>
      <dt>Agent hours</dt><dd>The live time of all sessions, added up. Clock hours count each moment once.</dd>
      <dt>Coverage</dt><dd>A harness that deletes old history gives a smaller number than the true one. The dates below show what each store still holds.</dd>
    </dl>
    ${machines ? `<h2>Machines</h2><p>Each machine counted its own history and sent only counts, project names and single words to the machine that built this page. A session that two machines hold is counted once.</p>${machines}` : ""}
    ${sources ? `<h2>Sources</h2>${sources}` : ""}
  </div>`;
  sheet.hidden = false;
}
sheet.addEventListener("click", (e) => {
  const t = e.target as HTMLElement;
  if (t === sheet || t.classList.contains("x")) sheet.hidden = true;
});
app.querySelector<HTMLButtonElement>(".about")!.onclick = about;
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
