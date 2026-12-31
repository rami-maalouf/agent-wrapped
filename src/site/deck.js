// telemetry: every screen is an instrument panel. one headline reading, one main chart, supporting gauges.
// three signal colors keep one meaning in the whole deck: chartreuse = the human, cyan = the agents, pink = look here.
(function () {
  const AW = window.AW;
  const C = {
    bg: "#070B10", ln: "#1D2835", grid: "#151F2A", cell: "#111A24", ink: "#E7EEF5", soft: "#B7C3D0", dim: "#8797A9", faint: "#566576",
    you: "#D8F24E", ag: "#46D3E6", hot: "#FF5C9A", oa: "#4FA3F7", an: "#FF8A3D", slate: "#2B3847",
  };
  // model colors: openai models are cool, anthropic models are warm
  const MC = {
    "GPT-5.3 Codex": "#5E7396", "GPT-5.4": "#86A3CC", "GPT-5.5": "#4C7DF0", "GPT-5.6 Sol": "#8F82FF", "GPT-6 Astra": "#35C9E8",
    "GPT-6.1 Sol": "#2F93E6", "GPT-6.2 Astra": "#A4EEF6", "GPT-6.2 Sol": "#6CB8FF", "GPT-6 Sol": "#5A8FBF",
    "Opus 4.8": "#B8693F", "Fable 5": "#F0A35A", "Opus 5.5": "#FF7B2E", "Fable 5.2": "#FFD08A", "Opus 5": "#D98A5A",
    "GPT-6.3 Astra": "#2BD9B4", "Opus 5.6": "#F2542D",
  };
  // a model that is not in the list gets a color of its vendor's family, in the order of its tokens
  const FAMILY = {
    Anthropic: ["#C77B4A", "#E8B88F", "#9C5A34", "#F0C9A6"],
    OpenAI: ["#4A6C96", "#7FA0C9", "#33567F", "#A9C3E3"],
    Google: ["#4FB783", "#A5DDB4", "#2F8A64", "#CDE9B8"],
    xAI: ["#9C8FD0", "#CBC2EC", "#7264AC", "#E0DAF5"],
    "": ["#5A6675", "#8A97A6", "#434E5B", "#AAB5C1"],
  };
  const given = {};
  const paint = (d) => {
    const next = {};
    for (const m of ((d.lab || {}).tokens || {}).byModel || []) {
      if (MC[m.label]) continue;
      const family = FAMILY[m.vendor] ? m.vendor : "";
      const i = next[family] || 0;
      next[family] = i + 1;
      given[m.label] = FAMILY[family][i % 4];
    }
  };
  const mcol = (label, vendor) => MC[label] || given[label] || (FAMILY[vendor] || FAMILY[""])[0];
  const vcol = (vendor) => (vendor === "Anthropic" ? C.an : vendor === "OpenAI" ? C.oa : C.dim);

  const esc = AW.esc;
  const r1 = (x) => Math.round(x * 10) / 10;
  const M3 = AW.MONTHS.map((m) => m.toUpperCase());
  const M1 = "JFMAMJJASOND".split("");
  const W = 922; // inner width of a panel

  const svg = (w, h, body) => `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${body}</svg>`;
  const tx = (x, y, s, cls = "", extra = "") => `<text x="${r1(x)}" y="${r1(y)}" class="${cls}" ${extra}>${s}</text>`;
  const rc = (x, y, w, h, fill, extra = "") => `<rect x="${r1(x)}" y="${r1(y)}" width="${r1(Math.max(0, w))}" height="${r1(Math.max(0, h))}" fill="${fill}" ${extra}/>`;
  const ln = (x1, y1, x2, y2, stroke, sw = 1, extra = "") => `<line x1="${r1(x1)}" y1="${r1(y1)}" x2="${r1(x2)}" y2="${r1(y2)}" stroke="${stroke}" stroke-width="${sw}" ${extra}/>`;
  const dot = (x, y, r, fill, extra = "") => `<circle cx="${r1(x)}" cy="${r1(y)}" r="${r}" fill="${fill}" ${extra}/>`;

  const doy = (s) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s || ""));
    return m ? Math.round((Date.UTC(+m[1], +m[2] - 1, +m[3]) - Date.UTC(+m[1], 0, 1)) / 864e5) : 0;
  };
  const monthStart = (yr, m) => Math.round((Date.UTC(yr, m, 1) - Date.UTC(yr, 0, 1)) / 864e5);
  const clockAdd = (hhmm, minutes) => {
    const [h, m] = String(hhmm).split(":").map(Number);
    const t = (((h * 60 + m + Math.round(minutes)) % 1440) + 1440) % 1440;
    return `${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`;
  };
  // 14082291895 -> "14.1B", 817792697 -> "818M", 14300 -> "14K"
  const sh0 = (v) => (v >= 1e9 ? (v / 1e9).toFixed(1) + "B" : v >= 1e6 ? Math.round(v / 1e6) + "M" : v >= 1e3 ? Math.round(v / 1e3) + "K" : String(Math.round(v)));
  const sh1 = (v) => (v >= 1e9 ? (v / 1e9).toFixed(1) + "B" : v >= 1e6 ? (v / 1e6).toFixed(1) + "M" : v >= 1e3 ? Math.round(v / 1e3) + "K" : String(Math.round(v)));
  const hh = (h) => String(((h % 24) + 24) % 24).padStart(2, "0") + ":00";
  // one stand-in letter for each project name when names are hidden
  const namer = (o) => {
    const seen = new Map();
    // max = the most letters that fit in the place of the name
    return (name, max = 34) => {
      if (!seen.has(name)) seen.set(name, seen.size);
      return AW.project(clip(String(name), max), seen.get(name), o);
    };
  };

  // how each number was counted is in the `method` field of the screen, not on the card
  // a long name is cut, so it cannot run into the column beside it
  const clip = (t, n) => (t.length > n ? t.slice(0, n - 1).trimEnd() + "…" : t);
  const frame = (d, n, title, body) => `<div class="tm">
    <div class="hd"><span><b>AGENT WRAPPED ${d.lab.meta.year}</b>${d.meta && d.meta.demo ? " / SAMPLE DATA" : ""}</span><span>${title} <b>${String(n).padStart(2, "0")}/10</b></span></div>
    ${body}
  </div>`;
  const head = (kk, fig, un, line, size = 200) =>
    `<div class="rd"><div class="kk">${kk}</div><div class="fg" style="font-size:${size}px">${fig}${un ? `<span class="un">${un}</span>` : ""}</div><p class="ln">${line}</p></div>`;
  const pn = (label, right, body, style = "") =>
    `<section class="pn" style="${style}"><div class="pl"><span>${label}</span><span class="pr">${right || ""}</span></div>${body}</section>`;
  // 1 -> "prompt", 2 -> "prompts"
  const pl = (n, word) => (Number(n) === 1 ? word : word + "s");
  const tile = (label, fig, sub, cls = "") => `<div class="tl"><div class="tl-l">${label}</div><div class="tl-f ${cls}">${fig}</div><div class="tl-s">${sub}</div></div>`;

  // twelve bars, one for each month. the largest month is full strength
  const monthBars = (values, x, y, w, h, color, opt = {}) => {
    const max = opt.max || AW.max(values) || 1;
    const pitch = w / 12;
    const bw = opt.bw || pitch * 0.72;
    let g = "";
    values.forEach((v, i) => {
      const bh = v > 0 ? Math.max(1.5, (v / max) * h) : 0;
      g += rc(x + i * pitch + (pitch - bw) / 2, y + h - bh, bw, bh, color, `opacity="${v === max ? 1 : opt.dimTo || 0.5}"`);
    });
    return g + ln(x, y + h + 0.5, x + w, y + h + 0.5, C.ln);
  };
  const monthAxis = (x, y, w, cls = "m f c") => M1.map((m, i) => tx(x + (i + 0.5) * (w / 12), y, m, cls)).join("");

  // the year strip: prompts above the line, tokens below it. one bar for each day
  const yearStrip = (d, w, up, dn, base) => {
    const P = d.lab.rhythm.byDay.prompts;
    const T = d.lab.rhythm.byDay.tokens;
    const dx = w / P.length;
    const mp = AW.max(P) || 1;
    const mt = AW.max(T) || 1;
    let g = "";
    for (let i = 0; i < P.length; i++) {
      if (P[i] > 0) g += rc(i * dx, base - Math.max(1.5, (P[i] / mp) * up), dx * 0.72, Math.max(1.5, (P[i] / mp) * up), C.you);
      if (T[i] > 0) g += rc(i * dx, base + 1, dx * 0.72, Math.max(1.5, (T[i] / mt) * dn), C.ag);
    }
    return { g, dx, mp, mt };
  };

  // the ten identity scores, the same rules as src/aggregate/archetype.ts
  const scores = (w) => {
    const cl = (x) => Math.max(0, Math.min(1, x));
    const p = Math.max(1, w.totals.prompts);
    const top = (w.models[0] || {}).share || 0;
    const strong = w.harnesses.filter((h) => h.share >= 0.08).length;
    const conc = w.totals.wallHours ? w.totals.agentHours / w.totals.wallHours : 1;
    const peak = (w.records.peakParallel || {}).count || 1;
    const streak = (w.records.longestStreak || {}).days || 0;
    const list = [
      { name: "Conductor", line: "You do not write the music. You point, and the whole pit plays.", score: cl(w.delegation.spawns / p / 0.25) * 0.5 + cl((peak - 2) / 8) * 0.3 + cl((conc - 1) / 1.5) * 0.2, why: `${AW.n(w.delegation.spawns)} agents started by agents, ${peak} live at once` },
      { name: "Night Shift", line: "The best ideas clock in after everyone else clocks out.", score: cl(w.records.nightShare / 0.3), why: `${Math.round(w.records.nightShare * 100)}% of prompts, 10 PM to 5 AM` },
      { name: "Dawn Patrol", line: "First light, first prompt. The agents were up before the coffee.", score: cl(w.records.morningShare / 0.3), why: `${Math.round(w.records.morningShare * 100)}% of prompts before 10 AM` },
      { name: "Polyglot", line: "Loyal to no lab. You speak every model's dialect.", score: cl((strong - 1) / 2) * 0.6 + cl((w.modelCount - 3) / 10) * 0.4, why: `${w.harnesses.length} harnesses, ${w.modelCount} model names` },
      { name: "Loyalist", line: "You found the one, and you never looked back.", score: cl((top - 0.7) / 0.25) * (strong <= 1 ? 1 : 0.5), why: `top model: ${Math.round(top * 100)}% of tokens` },
      { name: "Marathoner", line: "Other people take days off. You take a different project.", score: cl(streak / 60) * 0.6 + cl(w.totals.activeDays / 300) * 0.4, why: `${streak}-day streak, ${w.totals.activeDays} active days` },
      { name: "Novelist", line: "Why say it in ten words when a full chapter is available?", score: cl((w.voice.avgWords - 40) / 120), why: `${w.voice.avgWords} words in the average prompt` },
      { name: "Sniper", line: "Few words. One shot. The agents do the rest.", score: cl((14 - w.voice.medianWords) / 10) * 0.6 + cl(w.tools.perPrompt / 40) * 0.4, why: `typical prompt ${w.voice.medianWords} words, ${Math.round(w.tools.perPrompt)} tool calls each` },
      { name: "Shipper", line: "Talk is cheap. You measure the year in merged diffs.", score: cl(w.code.prs / 200) * 0.6 + cl(w.code.commits / 1500) * 0.4, why: `${AW.n(w.code.prs)} pull requests, ${AW.n(w.code.commits)} commits` },
      { name: "Backseat Driver", line: "You let the agent drive. You also grab the wheel a lot.", score: cl(w.chaos.perHundredPrompts / 12), why: `${AW.n(w.chaos.interrupts)} stops by hand, ${w.chaos.perHundredPrompts} per 100 prompts` },
    ];
    return list.sort((a, b) => b.score - a.score);
  };

  // dark or light text on a fill, from the fill's brightness
  const onColor = (hex) => {
    const v = parseInt(String(hex).slice(1), 16);
    const lum = (0.299 * ((v >> 16) & 255) + 0.587 * ((v >> 8) & 255) + 0.114 * (v & 255)) / 255;
    return lum > 0.55 ? "#06121A" : C.ink;
  };
  // a smooth line through points that keeps each point's height (no overshoot between weeks)
  const smooth = (pts) =>
    pts.map((p, i) => (i ? `C${r1((pts[i - 1][0] + p[0]) / 2)},${r1(pts[i - 1][1])} ${r1((pts[i - 1][0] + p[0]) / 2)},${r1(p[1])} ${r1(p[0])},${r1(p[1])}` : `M${r1(p[0])},${r1(p[1])}`)).join("");
  // midnight and noon read better as words
  const hourName = (h) => (h === 0 ? "midnight" : h === 12 ? "noon" : AW.hour(h));
  // "13:04" -> ["1:04", "PM"]
  const t12 = (hhmm) => {
    const [h, m] = String(hhmm).split(":").map(Number);
    return [`${h % 12 === 0 ? 12 : h % 12}:${String(m).padStart(2, "0")}`, h < 12 ? "AM" : "PM"];
  };
  // the parts of a day that starts at 05:00, as [first hour, last hour + 1, name]
  const PARTS = [[5, 12, "MORNING"], [12, 17, "AFTERNOON"], [17, 22, "EVENING"], [22, 29, "NIGHT"]];
  const firstWeek = (E) => {
    const t = E.weekStarts.map((_, w) => AW.sum(E.harnesses.map((h) => h.tokens[w])));
    const i = t.findIndex((v) => v > 0);
    return { tot: t, w0: i < 0 ? 0 : i };
  };
  // the model that led each week, as one band over the year. dx = pixels for each day
  // the model that led each week. a name is inside its part when it fits, large or small. a part
  // too narrow for its name gets the name under the band, once for each model, in up to three rows
  const leaderBand = (d, dx, y, h, withNames = true) => {
    const E = d.lab.eras;
    let g = rc(0, y, 365 * dx, h, C.cell);
    const named = new Set();
    const out = [];
    E.reigns.forEach((r) => {
      const x = r.fromWeek * 7 * dx;
      const wd = Math.min(365, (r.toWeek + 1) * 7) * dx - x;
      const col = mcol(r.model, r.vendor);
      g += rc(x, y, Math.max(1, wd - 2), h, col);
      if (!withNames) return;
      if (wd >= r.model.length * 12.5 + 20) {
        g += `<text x="${r1(x + 9)}" y="${r1(y + h / 2 + 8)}" style="fill:${onColor(col)}" class="b s24">${esc(r.model)}</text>`;
        named.add(r.model);
      } else if (wd >= r.model.length * 8.6 + 10) {
        g += `<text x="${r1(x + 5)}" y="${r1(y + h / 2 + 6)}" style="font-size:17px;fill:${onColor(col)}" class="b">${esc(r.model)}</text>`;
        named.add(r.model);
      } else out.push({ r, x: x + wd / 2, col });
    });
    const ends = [-Infinity, -Infinity, -Infinity];
    out.forEach((c) => {
      if (named.has(c.r.model)) return;
      const tw = c.r.model.length * 8.6 + 12;
      const x = Math.min(365 * dx - tw / 2, Math.max(tw / 2, c.x));
      const row = ends.findIndex((e) => x - tw / 2 >= e);
      if (row < 0) return;
      ends[row] = x + tw / 2;
      named.add(c.r.model);
      const ty = y + h + 22 + row * 21;
      g += ln(c.x, y + h, c.x, ty - 15, c.col, 1.5) + `<text x="${r1(x)}" y="${r1(ty)}" style="font-size:17px;fill:${c.col}" class="b c">${esc(c.r.model)}</text>`;
    });
    return g;
  };

  const css = `
.aw-telemetry-2{--ink:${C.ink};--soft:${C.soft};--dim:${C.dim};--faint:${C.faint};--ln:${C.ln};--you:${C.you};--ag:${C.ag};--hot:${C.hot};
  background:${C.bg};color:${C.ink};font-family:'Saira','Helvetica Neue',sans-serif;font-stretch:87.5%;font-variant-numeric:tabular-nums}
.aw-telemetry-2 .tm{position:absolute;inset:0;padding:44px 56px 38px;display:flex;flex-direction:column;justify-content:space-between;gap:16px;
  background:radial-gradient(900px 620px at 18% 4%,rgba(70,211,230,.07),transparent 70%),
  linear-gradient(rgba(130,170,210,.045) 1px,transparent 1px) 0 -1px/54px 54px,
  linear-gradient(90deg,rgba(130,170,210,.045) 1px,transparent 1px) -1px 0/54px 54px,${C.bg}}
.aw-telemetry-2 .hd,.aw-telemetry-2 .kk,.aw-telemetry-2 .fg,.aw-telemetry-2 .pl,.aw-telemetry-2 .tl-l,.aw-telemetry-2 .tl-f{font-family:'Martian Mono',ui-monospace,Menlo,monospace;font-stretch:75%}
.aw-telemetry-2 .hd{display:flex;justify-content:space-between;align-items:baseline;font-size:22px;letter-spacing:.06em;color:var(--dim);padding-bottom:14px;border-bottom:1px solid var(--ln);text-transform:uppercase;white-space:nowrap}
.aw-telemetry-2 .hd b{color:var(--ink);font-weight:500}
.aw-telemetry-2 .rd{margin-top:6px}
.aw-telemetry-2 .kk{font-size:22px;letter-spacing:.08em;text-transform:uppercase;color:var(--dim);white-space:nowrap}
.aw-telemetry-2 .fg{font-weight:600;line-height:.98;letter-spacing:-.045em;color:var(--ink);margin:6px 0 26px -6px;white-space:nowrap;display:flex;align-items:baseline}
.aw-telemetry-2 .fg .un{font-family:'Saira',sans-serif;font-stretch:87.5%;font-size:38px;line-height:1.08;font-weight:500;letter-spacing:0;color:var(--soft);margin:0 0 .72em 26px;white-space:normal;align-self:flex-end}
.aw-telemetry-2 .fg .pre{font-size:.2em;line-height:1.12;font-weight:500;letter-spacing:.04em;color:var(--dim);margin:0 16px 0 6px;align-self:center}
.aw-telemetry-2 .fg .to{display:inline-block;width:.5em;height:.07em;background:var(--you);margin:0 .14em;align-self:center;position:relative}
.aw-telemetry-2 .fg .to::after{content:"";position:absolute;right:-2px;top:50%;width:.16em;height:.16em;border-top:.07em solid var(--you);border-right:.07em solid var(--you);transform:translateY(-50%) rotate(45deg)}
.aw-telemetry-2 .ln{font-size:34px;line-height:1.26;font-weight:400;color:var(--soft);margin:0;max-width:960px}
.aw-telemetry-2 .ln b{color:var(--ink);font-weight:600}
.aw-telemetry-2 .y{color:var(--you)}
.aw-telemetry-2 .a{color:var(--ag)}
.aw-telemetry-2 .h{color:var(--hot)}
.aw-telemetry-2 .pn{position:relative;border:1px solid var(--ln);background:rgba(11,17,24,.88);padding:12px 22px 14px}
.aw-telemetry-2 .pn::before,.aw-telemetry-2 .pn::after{content:"";position:absolute;width:10px;height:10px;border:solid #3A4A5C;border-width:0}
.aw-telemetry-2 .pn::before{left:-1px;top:-1px;border-left-width:2px;border-top-width:2px}
.aw-telemetry-2 .pn::after{right:-1px;bottom:-1px;border-right-width:2px;border-bottom-width:2px}
.aw-telemetry-2 .pl{display:flex;justify-content:space-between;align-items:baseline;font-size:22px;letter-spacing:.04em;text-transform:uppercase;color:var(--dim);margin-bottom:8px;white-space:nowrap}
.aw-telemetry-2 .pl b{color:var(--ink);font-weight:500}
.aw-telemetry-2 .pl .pr{text-transform:none;letter-spacing:0}
.aw-telemetry-2 .pl i{display:inline-block;width:14px;height:14px;margin:0 8px 0 18px}
.aw-telemetry-2 svg{display:block;overflow:visible}
.aw-telemetry-2 svg text{font-family:'Saira',sans-serif;font-stretch:87.5%;font-size:22px;fill:${C.dim}}
.aw-telemetry-2 svg .m{font-family:'Martian Mono',ui-monospace,Menlo,monospace;font-stretch:75%}
.aw-telemetry-2 svg .i{fill:${C.ink}}
.aw-telemetry-2 svg .so{fill:${C.soft}}
.aw-telemetry-2 svg .f{fill:${C.faint}}
.aw-telemetry-2 svg .y{fill:${C.you}}
.aw-telemetry-2 svg .a{fill:${C.ag}}
.aw-telemetry-2 svg .h{fill:${C.hot}}
.aw-telemetry-2 svg .b{font-weight:600}
.aw-telemetry-2 svg .k{fill:#06121A}
.aw-telemetry-2 svg .halo{paint-order:stroke;stroke:#0B1118;stroke-width:7px;stroke-linejoin:round}
.aw-telemetry-2 svg .e{text-anchor:end}
.aw-telemetry-2 svg .c{text-anchor:middle}
.aw-telemetry-2 svg .s24{font-size:24px}
.aw-telemetry-2 svg .s26{font-size:26px}
.aw-telemetry-2 svg .s30{font-size:30px}
.aw-telemetry-2 svg .s36{font-size:36px}
.aw-telemetry-2 svg .s40{font-size:40px}
.aw-telemetry-2 svg .up{text-transform:uppercase;letter-spacing:.04em}
.aw-telemetry-2 .row{display:flex;gap:14px}
.aw-telemetry-2 .row>*{flex:1;min-width:0}
.aw-telemetry-2 .tl{border:1px solid var(--ln);background:rgba(11,17,24,.88);padding:10px 16px 12px}
.aw-telemetry-2 .tl-l{font-size:22px;letter-spacing:.04em;text-transform:uppercase;color:var(--dim);white-space:nowrap}
.aw-telemetry-2 .tl-f{font-size:46px;font-weight:600;letter-spacing:-.03em;line-height:1.12;white-space:nowrap}
.aw-telemetry-2 .tl-s{font-size:22px;line-height:1.15;color:var(--dim);white-space:nowrap}
.aw-telemetry-2 .six{display:grid;grid-template-columns:repeat(3,1fr);gap:12px 28px}
.aw-telemetry-2 .six .tl{border:0;background:none;padding:0}
.aw-telemetry-2 .idn{font-family:'Saira',sans-serif;font-stretch:75%;font-weight:800;letter-spacing:-.01em;line-height:.86;text-transform:uppercase;color:var(--you);margin:4px 0 14px -4px;white-space:nowrap}
.aw-telemetry-2 .idn small{display:block;font-size:56px;line-height:1;font-weight:600;color:var(--ink);letter-spacing:.02em}
`;

  const screens = [
    // 1. overview
    {
      id: "overview",
      topic: "open",
      also: ["rhythm", "where"],
      title: "Year overview",
      metrics: ["prompts", "active days", "prompts and tokens for each day", "top model each week", "top 8 models by share of tokens", "top projects by week"],
      method: "A prompt is one message that you typed; slash commands are not counted. Tokens are input, output, cache reads and cache writes. The numbers end on the last day with a record. Early in the year some stores hold prompts but no token counts, so the token bars start later. The band under the strip is the model with the most tokens in each week; its run of weeks is one reign. Model shares are of all tokens with a model name.",
      render(d, o) {
        const L = d.lab;
        const R = L.rhythm;
        const yr = L.meta.year;
        const pj = namer(o);
        const up = 176;
        const dn = 150;
        const base = 52 + up;
        const H = base + dn + 70;
        const S = yearStrip(d, W, up, dn, base);
        let g = "";
        for (let m = 0; m < 12; m++) {
          const x = monthStart(yr, m) * S.dx;
          g += ln(x, 50, x, H - 34, C.grid) + tx(x + 6, H - 8, M3[m], "m f");
        }
        g += S.g + ln(0, base + 0.5, W, base + 0.5, "#33414F");
        const bp = R.biggestDaysByPrompts[0];
        const bt = R.biggestDaysByTokens[0];
        if (bp) {
          const x = doy(bp.date) * S.dx + S.dx * 0.36;
          g += dot(x, base - up, 5, C.hot) + (x < 400 ? ln(x, base - up, x + 10, 36, C.hot, 1.5) + tx(Math.max(x + 16, 140), 38, `${AW.date(bp.date)} · ${AW.n(bp.prompts)} ${pl(bp.prompts, "prompt")}`, "h") : ln(x, base - up, x - 10, 36, C.hot, 1.5) + tx(x - 16, 38, `${AW.date(bp.date)} · ${AW.n(bp.prompts)} prompts`, "h e"));
        }
        if (bt) {
          const x = doy(bt.date) * S.dx + S.dx * 0.36;
          g += dot(x, base + dn + 1, 5, C.hot) + (x < 400 ? ln(x, base + dn + 1, x + 10, base + dn + 20, C.hot, 1.5) + tx(Math.max(x + 16, 140), base + dn + 28, `${AW.date(bt.date)} · ${AW.short(bt.tokens)} tokens`, "h") : ln(x, base + dn + 1, x - 10, base + dn + 20, C.hot, 1.5) + tx(x - 16, base + dn + 28, `${AW.date(bt.date)} · ${AW.short(bt.tokens)} tokens`, "h e"));
        }
        g += tx(0, 38, "PROMPTS", "m y") + tx(0, base + dn + 28, "TOKENS", "m a");
        const strip = pn(`<b>${yr}</b> day by day`, "", svg(W, H, g));

        // the models in order of their share, and the model that led each week, on the strip's axis
        const ms = L.tokens.byModel.slice(0, 8);
        const smax = (ms[0] || {}).share || 1;
        let mg = tx(0, 22, "TOP MODEL EACH WEEK", "m f") + leaderBand(d, S.dx, 34, 48);
        const ly = 176;
        ms.forEach((m, i) => {
          const x = i < 4 ? 0 : 478;
          const y = ly + (i % 4) * 48;
          const col = mcol(m.label, m.vendor);
          mg += tx(x, y + 30, String(i + 1), "m f") + rc(x + 34, y + 14, 16, 16, col) + tx(x + 60, y + 31, esc(clip(m.label, 15)), i === 0 ? "i b s26" : "i s26");
          mg += rc(x + 254, y + 13, Math.max(2, (m.share / smax) * 120), 22, col) + tx(x + 444, y + 31, AW.pct(m.share), "m e " + (i === 0 ? "i b" : "so"));
        });
        const tiles = pn("Models, by share of tokens", `${ms.length} of <b>${AW.n(L.tokens.byModel.length)}</b>`, svg(W, ly + 4 * 48, mg));

        const list = L.projects.list.slice(0, 8);
        const wmax = AW.max(list.map((p) => AW.max(p.weeklyPrompts))) || 1;
        let q = tx(262, 22, "PROMPTS BY WEEK", "m f") + tx(790, 22, "PROMPTS", "m f e") + tx(W, 22, "TOKENS", "m f e");
        for (let m = 0; m < 12; m++) q += ln(262 + (monthStart(yr, m) / 7) * 7.6, 32, 262 + (monthStart(yr, m) / 7) * 7.6, 32 + list.length * 50, C.grid);
        list.forEach((p, i) => {
          const y = 34 + i * 50;
          q += tx(0, y + 36, pj(p.name, 19), "i s26");
          p.weeklyPrompts.forEach((v, k) => {
            if (v > 0) q += rc(262 + k * 7.6, y + 44 - Math.max(1.5, (v / wmax) * 40), 5.6, Math.max(1.5, (v / wmax) * 40), C.you);
          });
          q += ln(262, y + 44.5, 262 + 53 * 7.6, y + 44.5, C.ln) + tx(790, y + 36, AW.n(p.prompts), "m y e s24") + tx(W, y + 36, AW.short(p.tokens), "m a e s24");
        });
        const where = pn("Top projects", `${list.length} of <b>${AW.n(L.projects.projectCount)}</b>`, svg(W, 34 + list.length * 50 + 4, q));

        const perDay = Math.round(d.totals.prompts / Math.max(1, R.activeDays));
        const body =
          head("Prompts you typed", AW.n(d.totals.prompts), "", `That is <b class="y">${perDay} ${pl(perDay, "prompt")}</b> on ${R.activeDays === 1 ? "your <b>one active day</b>" : `each of your <b>${AW.n(R.activeDays)} active days</b>`}.`, 196) +
          strip +
          tiles +
          where;
        return frame(d, 1, "Overview", body);
      },
    },

    // 2. burn
    {
      id: "burn",
      topic: "burn",
      also: [],
      title: "The burn panel",
      metrics: ["list-price equivalent", "tokens against list price by model", "tokens by month and model", "prompts by month", "tokens for each prompt by month"],
      method: "Every response's tokens (input, output, cache reads and cache writes) times the public API price of its model. It is an estimate at list prices and not a bill: a subscription costs far less. Models with no public price are left out, so the total is a lower bound. Tokens for each prompt are the month's tokens divided by the month's prompts, for months with 50 prompts or more; a month in which a store kept prompts but no token counts shows a value that is too low.",
      render(d, o) {
        const L = d.lab;
        const K = L.cost;
        const T = L.tokens;
        // tokens against the list price, by model
        const cost = new Map(K.byModel.map((m) => [m.id, m]));
        const rows = T.byModel.slice(0, 8).map((m) => ({ label: m.label, vendor: m.vendor, priced: cost.has(m.id), ts: m.share, us: ((cost.get(m.id) || {}).usd || 0) / (K.usd || 1), usd: (cost.get(m.id) || {}).usd || 0 }));
        rows.push({ label: "all others", vendor: "", priced: T.byModel.slice(8).some((m) => cost.has(m.id)), ts: Math.max(0, 1 - AW.sum(rows.map((r) => r.ts))), usd: Math.max(0, K.usd - AW.sum(rows.map((r) => r.usd))), us: 0, other: true });
        rows[rows.length - 1].us = rows[rows.length - 1].usd / (K.usd || 1);
        if (T.byModel.length <= 8 && rows[rows.length - 1].ts < 0.0005) rows.pop();
        const smax = Math.max(AW.max(rows.map((r) => r.ts)), AW.max(rows.map((r) => r.us))) || 1;
        const bw = 250;
        const rp = 56;
        let g = tx(206, 22, "TOKENS", "m f") + tx(552, 22, "LIST PRICE", "m f");
        const flip = rows.filter((r) => !r.other && r.priced && r.us > r.ts).sort((a, b) => b.us - b.ts - (a.us - a.ts))[0];
        rows.forEach((r, i) => {
          const y = 34 + i * rp;
          const col = r.other ? C.slate : mcol(r.label, r.vendor);
          g += tx(0, y + 36, esc(r.label), r.other ? "s26" : "i s26");
          g += rc(206, y + 10, Math.max(2, (r.ts / smax) * bw), 34, col) + tx(206 + (r.ts / smax) * bw + 10, y + 36, AW.pct(r.ts), "m so s24");
          const hot = r === flip;
          if (!r.priced) {
            if (r.ts > 0) g += tx(552, y + 36, "no public price", "f s24");
            return;
          }
          g += rc(552, y + 10, Math.max(2, (r.us / smax) * bw), 34, col) + tx(552 + (r.us / smax) * bw + 10, y + 36, `${AW.usd(r.usd)}`, hot ? "m h b s24" : "m so s24");
        });
        if (flip) {
          const fi = rows.indexOf(flip);
          const y0 = 34 + fi * rp + 50;
          g += ln(880, y0, 880, y0 + 62, C.hot, 1.5) + tx(W, y0 + 92, `${AW.pct(flip.ts)} of the tokens,`, "h e") + tx(W, y0 + 120, `${AW.pct(flip.us)} of the price`, "h e b");
        }
        const byModel = pn("By model", "", svg(W, 34 + rows.length * rp + 2, g));

        // tokens by month, stacked by model
        const series = T.byMonthModel.series;
        const tot = T.byMonth.total;
        // grid lines at a round step (1, 2 or 5 times a power of ten), with room above the tallest month for its labels
        const tmx = AW.max(tot) * 1.06 || 1;
        const mag = Math.pow(10, Math.floor(Math.log10(tmx / 3)));
        const gstep = [1, 2, 5, 10].map((k) => k * mag).find((v) => tmx / v <= 4.5) || mag * 10;
        const top = Math.ceil(tmx / gstep) * gstep;
        const x0 = 100;
        const cw = (W - x0) / 12;
        const yb = 588;
        const ph = 564;
        let m = "";
        for (let v = gstep; v <= top * 1.001; v += gstep) m += ln(x0, yb - (v / top) * ph, W, yb - (v / top) * ph, C.grid) + tx(x0 - 10, yb - (v / top) * ph + 8, sh0(v).replace(".0", ""), "m f e");
        tot.forEach((t, i) => {
          let y = yb;
          const x = x0 + i * cw + 9;
          const parts = series.map((s) => [s.values[i], mcol(s.label, s.vendor)]).concat([[T.byMonthModel.other[i], C.slate]]);
          parts.forEach(([v, col]) => {
            const h = (v / top) * ph;
            if (h > 0.3) m += rc(x, y - h, cw - 18, h, col, `stroke="${C.bg}" stroke-width="1"`);
            y -= h;
          });
          if (t > 0) m += tx(x + (cw - 18) / 2, y - 8, sh0(t), "m so c");
          const pr = L.voice.byMonth.prompts[i];
          const pmax = AW.max(L.voice.byMonth.prompts) || 1;
          m += rc(x, yb + 68 - (pr / pmax) * 50, cw - 18, (pr / pmax) * 50, C.you);
          m += tx(x + (cw - 18) / 2, yb + 98, M3[i], "m f c");
          if (pr >= 50 && t > 0) m += tx(x + (cw - 18) / 2, yb + 132, sh1(t / pr), "m i c");
        });
        m += ln(x0, yb + 0.5, W, yb + 0.5, "#33414F") + ln(x0, yb + 68.5, W, yb + 68.5, C.ln);
        m += tx(0, yb + 64, "PROMPTS", "m y") + tx(0, yb + 132, "TOKENS", "m f") + tx(0, yb + 158, "PER PROMPT", "m f");
        const pk = tot.indexOf(AW.max(tot));
        m += tx(Math.min(W - 80, Math.max(x0 + 80, x0 + pk * cw + cw / 2)), yb - (tot[pk] / top) * ph - 40, `${AW.pct(tot[pk] / T.total)} of the year`, "h c b");
        const key = series.slice(0, 6).map((s) => `<i style="background:${mcol(s.label, s.vendor)}"></i>${esc(s.label)}`).join("");
        const byMonth = pn("Tokens by month", "", `<div class="lg">${key}<i style="background:${C.slate}"></i>other</div>` + svg(W, yb + 164, m));

        const body =
          (K.byModel.length
            ? head("At API list prices", `<span class="pre">AT<br>LEAST</span>${AW.usd(K.usd)}`, "", `For <b class="a">${AW.short(T.total)} tokens</b>. An estimate, not your bill.`, 174)
            : head("Tokens", AW.short(T.total), "", T.total ? "None of these models has a public price." : "The history here holds no token counts.", 190)) +
          byModel +
          byMonth;
        return frame(d, 2, "Burn", body);
      },
    },

    // 3. stack
    {
      id: "stack",
      topic: "stack",
      also: ["eras"],
      title: "Harnesses and models",
      metrics: ["top model share", "every harness by week", "tokens by week and model", "top 8 models: share, first used, weeks in use"],
      method: "Share is of all tokens with a model name. In each harness row the weekly bars are scaled to the largest week of that row. In the model shape, each week is blended with the week before and after it (a quarter each), and the height of a week is the square root of its tokens, so quiet weeks stay visible; each model's part of a week is its share of that week. All models are one stack, with the oldest model at the bottom; grey is all other models. A name is inside its model where there is room, and above the stack with a line to its model where there is not. Weeks in use are weeks with a response from the model.",
      render(d, o) {
        const L = d.lab;
        const E = L.eras;
        const yr = L.meta.year;
        const cx = 232;
        const cwk = 8.5; // pixels for each week
        const bw = 6.3;
        const xw = (w) => cx + w * cwk;
        // harnesses, as in telemetry
        const hs = E.harnesses.slice().sort((a, b) => AW.sum(b.prompts) - AW.sum(a.prompts));
        const firstUse = new Map(L.firsts.harnesses.map((h) => [h.id, h.date]));
        const hp = 70;
        let g = tx(806, 22, "PROMPTS", "m y e") + tx(W, 22, "TOKENS", "m a e");
        for (let m = 0; m < 12; m++) g += ln(xw(monthStart(yr, m) / 7), 30, xw(monthStart(yr, m) / 7), 34 + hs.length * hp, C.grid) + tx(xw(monthStart(yr, m) / 7) + 4, 22, M1[m], "m f");
        hs.forEach((h, i) => {
          const y = 34 + i * hp;
          const mid = y + 36;
          const pm = AW.max(h.prompts) || 1;
          const tm = AW.max(h.tokens) || 1;
          g += tx(0, y + 32, esc(h.name), "i s26 b") + tx(0, y + 58, firstUse.get(h.id) ? `since ${AW.date(firstUse.get(h.id))}` : "", "");
          h.prompts.forEach((v, w) => {
            if (v > 0) g += rc(xw(w), mid - Math.max(1.5, (v / pm) * 30), bw, Math.max(1.5, (v / pm) * 30), C.you);
          });
          h.tokens.forEach((v, w) => {
            if (v > 0) g += rc(xw(w), mid + 1, bw, Math.max(1.5, (v / tm) * 27), C.ag);
          });
          g += ln(cx, mid + 0.5, xw(53), mid + 0.5, "#33414F");
          g += tx(806, y + 45, AW.n(AW.sum(h.prompts)), "m y e s26") + tx(W, y + 45, AW.sum(h.tokens) ? AW.short(AW.sum(h.tokens)) : "", "m a e s26");
        });
        const harness = pn(`<b>${hs.length}</b> harnesses by week`, "", svg(W, 34 + hs.length * hp + 2, g));

        // the mass of the year: one shape, each week as tall as its tokens, split by model
        const { tot, w0 } = firstWeek(E);
        const w1 = E.lastWeek;
        const span = new Map(E.modelSpans.map((m) => [m.label, m]));
        const first = (label) => (span.get(label) || {}).firstSeen || "";
        // one stack of every model: the oldest at the bottom
        const all = E.models.slice().sort((a, b) => first(b.label).localeCompare(first(a.label)));
        // each week is blended with its neighbours, so the shape reads as a mass and not as spikes
        const ease = (vals) => vals.map((v, w) => 0.25 * (vals[w - 1] ?? v) + 0.5 * v + 0.25 * (vals[w + 1] ?? v));
        const known = E.weekStarts.map((_, w) => AW.sum(all.map((m) => m.tokens[w])));
        const rest = tot.map((t, w) => Math.max(0, t - known[w]));
        // the grey part, all other models, is on top
        const layers = [{ label: "", col: C.slate, vals: ease(rest) }].concat(all.map((m) => ({ label: m.label, col: mcol(m.label, m.vendor), vals: ease(m.tokens) })));
        const tt = E.weekStarts.map((_, w) => AW.sum(layers.map((l) => l.vals[w])));
        const top = 64;
        const half = 200;
        const mid = top + 2 * half;
        const tmax = AW.max(tt) || 1;
        const X = (w) => ((w - w0 + 0.5) / (w1 - w0 + 1)) * W;
        const K = 2 * half;
        let s = "";
        const cutsOf = [];
        const edges = [];
        for (let w = w0; w <= w1; w++) {
          const t = tt[w] || 0;
          const th = t > 0 ? Math.sqrt(t / tmax) * K : 0;
          let y = mid - th;
          const cuts = [y];
          layers.forEach((l) => {
            y += t > 0 ? (l.vals[w] / t) * th : 0;
            cuts.push(y);
          });
          cutsOf[w] = cuts;
          edges.push([X(w), cuts]);
        }
        // a name goes where its model stays tall enough for the whole width of the name: large if
        // it fits, small if not. a model with no room at all gets its name above the stack
        const wk = W / (w1 - w0 + 1);
        const fit = (l, k, cw, need) => {
          const reach = Math.max(1, Math.floor((l.label.length * cw) / 2 / wk));
          let b = null;
          for (let w = w0 + reach; w <= w1 - reach; w++) {
            let hi = -Infinity;
            let low = Infinity;
            for (let v = w - reach; v <= w + reach; v++) {
              hi = Math.max(hi, cutsOf[v][k]);
              low = Math.min(low, cutsOf[v][k + 1]);
            }
            if (low - hi >= need && (!b || b.h < low - hi)) b = { w, y: hi, h: low - hi };
          }
          return b;
        };
        let names = "";
        const calls = [];
        layers.forEach((l, k) => {
          if (!l.label) return;
          const big = fit(l, k, 12.5, 32);
          const small = big ? null : fit(l, k, 8.6, 21);
          if (big) names += `<text x="${r1(X(big.w))}" y="${r1(big.y + big.h / 2 + 8)}" class="b c s24" style="fill:${onColor(l.col)}">${esc(l.label)}</text>`;
          else if (small) names += `<text x="${r1(Math.min(W - l.label.length * 4.3 - 4, X(small.w)))}" y="${r1(small.y + small.h / 2 + 6)}" class="b c" style="font-size:17px;fill:${onColor(l.col)}">${esc(l.label)}</text>`;
          else {
            let pw = -1;
            for (let w = w0; w <= w1; w++) if (pw < 0 || cutsOf[w][k + 1] - cutsOf[w][k] > cutsOf[pw][k + 1] - cutsOf[pw][k]) pw = w;
            if (pw >= 0 && cutsOf[pw][k + 1] - cutsOf[pw][k] > 1.5) calls.push({ l, k, w: pw });
          }
        });
        const boxes = [];
        calls
          .sort((a, b) => a.w - b.w)
          .forEach((c) => {
            const tw2 = c.l.label.length * 9 + 10;
            const x = Math.min(W - tw2 / 2, Math.max(tw2 / 2, X(c.w)));
            let skyline = Infinity;
            for (let w = w0; w <= w1; w++) if (Math.abs(X(w) - x) <= tw2 / 2 + wk) skyline = Math.min(skyline, cutsOf[w][0]);
            let y = Math.max(16, skyline - 16);
            while (boxes.some((b) => Math.abs(b.x - x) < (b.w + tw2) / 2 && Math.abs(b.y - y) < 20) && y > 16) y -= 20;
            boxes.push({ x, y, w: tw2 });
            const cy = (cutsOf[c.w][c.k] + cutsOf[c.w][c.k + 1]) / 2;
            names += ln(X(c.w), cy, x, y + 5, c.l.col, 1.2) + dot(X(c.w), cy, 3, c.l.col, `stroke="${C.bg}" stroke-width="1"`);
            names += `<text x="${r1(x)}" y="${r1(y)}" class="b c halo" style="font-size:17px;fill:${c.l.col}">${esc(c.l.label)}</text>`;
          });
        layers.forEach((l, k) => {
          const upper = edges.map(([x, c]) => [x, c[k]]);
          const lower = edges.map(([x, c]) => [x, c[k + 1]]).reverse();
          const back = smooth(lower).replace(/^M/, "L");
          s += `<path d="${smooth(upper)}${back}Z" fill="${l.col}" stroke="${C.bg}" stroke-width=".8"/>`;
        });
        s += ln(0, mid + 0.5, W, mid + 0.5, "#33414F") + names;
        for (let m = 0; m < 12; m++) {
          const w = monthStart(yr, m) / 7;
          if (w < w0 - 0.5 || w > w1 + 0.5) continue;
          s += tx(X(w - 0.5), top + 2 * half + 30, M3[m], "m f");
        }
        const mass = pn("Tokens by week, by model", "", svg(W, top + 2 * half + 36, s));

        // the eight models with their dates
        const ms = L.tokens.byModel.slice(0, 8);
        const byId = new Map(E.modelSpans.map((m) => [m.id, m]));
        let q = "";
        ms.forEach((m, i) => {
          const x = i < 4 ? 0 : 478;
          const y = (i % 4) * 46;
          const sp = byId.get(m.id);
          q += rc(x, y + 14, 16, 16, mcol(m.label, m.vendor)) + tx(x + 26, y + 31, esc(clip(m.label, 14)), i === 0 ? "i b s26" : "i s26");
          q += tx(x + 330, y + 31, sp ? `${AW.date(sp.firstSeen)} · ${sp.activeWeeks} wk` : "", "so e") + tx(x + 444, y + 31, AW.pct(m.share), "m e " + (i === 0 ? "i b" : "so"));
        });
        const list = pn("Top 8 models", "first used · weeks · share", svg(W, 4 * 46 + 2, q));

        const t = ms[0];
        const ts = t ? byId.get(t.id) : null;
        const body =
          (t
            ? `<div class="rd"><div class="kk">Top model</div>
            <div class="fg" style="font-size:190px">${AW.pct(t.share)}<span class="un"><b style="display:block;font-size:92px;line-height:.9;font-weight:700;font-stretch:75%;color:${mcol(t.label, t.vendor)};text-transform:uppercase;white-space:nowrap">${esc(t.label)}</b>of all tokens</span></div>
            <p class="ln">${ts ? `<b>${ts.activeWeeks} ${pl(ts.activeWeeks, "week")}</b> of use ${ts.activeWeeks === 1 ? "was" : "were"} enough to pass every other model.` : ""}</p></div>`
            : "") +
          harness +
          mass +
          list;
        return frame(d, 3, "Stack", body);
      },
    },

    // 4. projects and machines
    {
      id: "where",
      topic: "where",
      also: [],
      title: "Projects and machines",
      metrics: ["projects", "the most demanding project", "top 10 projects: weeks, prompts, tokens, tokens per prompt against your average, active days, top model", "machines: share of tokens, prompts, active days"],
      method: "A project is the git repository or the folder that a session ran in. The strip of a project is the year, with a mark for each week with a prompt, brighter for more prompts. Tokens include the agents that worked below the project. Per prompt is the project's tokens divided by its prompts, against the same number for the whole year: 3× means one prompt in this project used three times the tokens of your average prompt. The most demanding project is the one with the most tokens. Work with no project (in the home folder or in a scratch folder) counts in every total, but not here. With more than one machine, every number in these cards is the sum of all of them, and the share of a machine is its share of the tokens.",
      render(d, o) {
        const L = d.lab;
        const P = L.projects;
        const yr = L.meta.year;
        const pj = namer(o);
        const hot = P.list.slice().sort((a, b) => b.tokens - a.tokens)[0];
        const avgTok = L.tokens.total / Math.max(1, d.totals.prompts);
        const times = (v) => (v >= 9.95 ? Math.round(v) : v.toFixed(1)) + "×";
        const hotName = hot ? pj(hot.name) : "";
        const list = P.list.slice(0, 10);
        const n = L.meta.weekCount || 53;
        const sx = 280;
        const swd = 260;
        const st = swd / n;
        const rp = 84;
        let g = tx(0, 22, "PROJECT", "m f") + tx(640, 22, "PROMPTS", "m y e") + tx(770, 22, "TOKENS", "m a e") + tx(W, 22, "PER PROMPT", "m i e");
        for (let m = 0; m < 12; m++) g += tx(sx + (monthStart(yr, m) / 7) * st, 22, M1[m], "m f");
        list.forEach((p, i) => {
          const y = 34 + i * rp;
          const isHot = hot && p.name === hot.name;
          g += ln(0, y + 0.5, W, y + 0.5, C.grid);
          g += tx(0, y + 42, String(i + 1), "m f") + tx(40, y + 42, pj(p.name, 19), isHot ? "h b s26" : "i b s26");
          g += tx(40, y + 70, `${AW.n(p.activeDays)} ${pl(p.activeDays, "day")} · ${esc(clip(p.topModel || "", 15))}`, "");
          const mx = AW.max(p.weeklyPrompts) || 1;
          g += ln(sx, y + 64.5, sx + swd, y + 64.5, C.ln);
          p.weeklyPrompts.forEach((v, k) => {
            if (v > 0) g += rc(sx + k * st, y + 18, st - 1.2, 46, isHot ? C.hot : C.you, `opacity="${r1(0.25 + 0.75 * Math.sqrt(v / mx))}"`);
          });
          const per = p.tokens / Math.max(1, p.prompts) / Math.max(1, avgTok);
          g += tx(640, y + 50, AW.n(p.prompts), "m y e s26") + tx(770, y + 50, AW.short(p.tokens), "m e s26 " + (isHot ? "h b" : "a"));
          g += tx(W, y + 50, times(per), "m e s30 " + (isHot ? "h b" : per >= 1 ? "i b" : "f"));
        });
        const table = pn(list.length > 1 ? `Top ${list.length} projects` : "Projects", `per prompt: tokens against your average prompt`, svg(W, 34 + list.length * rp + 2, g));

        // machines, as big shares
        const ms = (d.machines || []).slice(0, 4);
        let mach = "";
        if (ms.length > 1) {
          const tt = AW.sum(ms.map((m) => m.tokens)) || 1;
          const cw = W / ms.length;
          let b = "";
          let x = 0;
          ms.forEach((m, i) => {
            const sh = m.tokens / tt;
            b += rc(x, 0, Math.max(2, sh * W - 3), 14, C.ag, `opacity="${r1(1 - i * 0.25)}"`);
            x += sh * W;
          });
          const cols = ms
            .map((m, i) => {
              const sh = m.tokens / tt;
              return `<div style="width:${cw}px;min-width:0"><div class="tl-f a" style="font-size:72px;opacity:${r1(1 - i * 0.2)}">${AW.pct(sh, sh < 0.01 ? 1 : 0)}</div><div style="font-size:30px;font-weight:600;color:${C.ink};white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${AW.machine(m, i, o)}</div><div class="tl-s">${AW.n(m.prompts)} prompts · ${AW.n(m.activeDays)} ${m.activeDays === 1 ? "day" : "days"}</div></div>`;
            })
            .join("");
          mach = pn(`<b>${ms.length}</b> machines`, "share of tokens", svg(W, 16, b) + `<div style="display:flex;margin-top:10px">${cols}</div>`);
        }
        const body =
          head("Where the work went", AW.n(P.projectCount), pl(P.projectCount, "project"), hot ? `The most demanding was <b class="h">${hotName}</b>: ${AW.pct(hot.prompts / Math.max(1, d.totals.prompts))} of the prompts, ${AW.pct(hot.tokens / L.tokens.total)} of the tokens.` : "", 228) +
          table +
          mach;
        return frame(d, 4, "Projects", body);
      },
    },
    // 5. rhythm
    {
      id: "rhythm",
      topic: "rhythm",
      also: [],
      title: "Hours and calendar",
      metrics: ["first and last prompt of a typical day", "share of prompts and tokens by hour", "weekday by hour grids", "prompt calendar", "burn calendar", "streak"],
      method: "Times are local. A day runs from 5 AM to 5 AM. Morning is 5 AM to noon, afternoon noon to 5 PM, evening 5 PM to 10 PM, night 10 PM to 5 AM. Work after midnight belongs to the evening before. The first and last prompt are medians over your active days. The hour chart shows the share of the year's prompts and of the year's tokens in each hour; when two hours are within 10 percent of each other, the card does not call one of them the peak. In the grids and the calendars a brighter cell is a larger count, on a square-root scale. In the calendars a column is a week, from Monday to Sunday.",
      render(d, o) {
        const L = d.lab;
        const R = L.rhythm;
        const yr = L.meta.year;
        const h0 = L.meta.dayStartHour || 5;
        if (!R.firstPrompt || !R.lastPrompt) return frame(d, 5, "Rhythm", head("Your typical day", "--:--", "", "No prompts recorded."));
        const order = Array.from({ length: 24 }, (_, j) => (j + h0) % 24);
        // 24 hours: share of the year's prompts and tokens in each hour
        const pT = AW.sum(R.byHour.prompts) || 1;
        const tT = AW.sum(R.byHour.tokens) || 1;
        const ps = order.map((h) => R.byHour.prompts[h] / pT);
        const ts = order.map((h) => R.byHour.tokens[h] / tT);
        const x0 = 62;
        const sw = (W - x0) / 24;
        const yb = 440;
        const ph = 352;
        const ymax = Math.ceil(Math.max(AW.max(ps), AW.max(ts)) * 50) / 50;
        const Y = (v) => yb - (v / ymax) * ph;
        let g = "";
        // the parts of the day, as bands behind the chart, named at the top
        PARTS.forEach(([a, b, name], k) => {
          const xa = x0 + (a - h0) * sw;
          const xb = x0 + (b - h0) * sw;
          g += rc(xa, 46, xb - xa - 2, yb - 46, k === 3 ? "#0D1726" : k % 2 ? "#0B121A" : "#0E1620") + rc(xa, 0, xb - xa - 2, 34, k === 3 ? "#16223A" : C.cell);
          g += tx((xa + xb) / 2, 25, name, "m c " + (k === 3 ? "so" : "f"));
        });
        const tick = [0.02, 0.05, 0.1, 0.2].find((k) => ymax / k <= 6.5) || 0.25;
        for (let v = tick; v <= ymax + 1e-9; v += tick) g += ln(x0, Y(v), W, Y(v), C.grid) + tx(x0 - 10, Y(v) + 8, `${Math.round(v * 100)}%`, "m f e");
        const step = (vals) => vals.map((v, j) => `${j ? "L" : "M"}${r1(x0 + j * sw)},${r1(Y(v))}H${r1(x0 + (j + 1) * sw)}`).join("");
        g += `<path d="${step(ts)}V${yb}H${x0}Z" fill="${C.ag}" opacity=".13"/><path d="${step(ps)}V${yb}H${x0}Z" fill="${C.you}" opacity=".13"/>`;
        g += `<path d="${step(ts)}" fill="none" stroke="${C.ag}" stroke-width="3" stroke-linejoin="round"/><path d="${step(ps)}" fill="none" stroke="${C.you}" stroke-width="3" stroke-linejoin="round"/>`;
        g += ln(x0, yb + 0.5, W, yb + 0.5, "#33414F");
        // a tick for every hour, a name every three hours, in the middle of its hour
        order.forEach((h, j) => {
          g += ln(x0 + (j + 0.5) * sw, yb, x0 + (j + 0.5) * sw, yb + (h % 3 === 0 ? 9 : 5), h % 3 === 0 ? C.dim : C.faint);
          if (h % 3 === 0) g += tx(x0 + (j + 0.5) * sw, yb + 34, h === 0 ? "12 AM" : h === 12 ? "noon" : AW.hour(h), "c " + (h === 0 || h === 12 ? "i" : "so"));
        });
        // the two hours that the readout names
        const hp = R.peakHours.prompts;
        const ht = R.peakHours.tokens;
        const jp = order.indexOf(hp);
        const jt = order.indexOf(ht);
        // two names that are close go to the two sides of their dots
        const near = ht !== hp && Math.abs(jp - jt) < 3;
        const peakAt = (j, v, h, left) =>
          dot(x0 + (j + 0.5) * sw, Y(v), 6, C.hot) + tx(x0 + (j + 0.5) * sw + (near ? (left ? -4 : 4) : 0), Y(v) - 16, hourName(h), `h ${near ? (left ? "e" : "") : "c"} b halo`);
        g += peakAt(jp, ps[jp], hp, jp < jt);
        if (ht !== hp) g += peakAt(jt, ts[jt], ht, jt < jp);
        // the typical day, on the same hour axis
        const mx = (min) => x0 + ((min / 60 - h0 + 24) % 24) * sw;
        const xa = mx(R.firstPrompt.minutes);
        const xb = mx(R.lastPrompt.minutes);
        g += ln(xa, yb + 62, xb, yb + 62, C.you, 3) + ln(xa, yb + 52, xa, yb + 72, C.you, 3) + ln(xb, yb + 52, xb, yb + 72, C.you, 3);
        g += tx((xa + xb) / 2, yb + 98, "first to last prompt", "y c");
        const clock = pn("Each hour of the day", `<i style="background:${C.you}"></i>prompts<i style="background:${C.ag}"></i>tokens`, svg(W, yb + 106, g));

        // weekday by hour, twice
        const gridOf = (vals, color, gx, label) => {
          const mxv = AW.max(vals.map((r) => AW.max(r))) || 1;
          let s = "";
          vals.forEach((row, a) => {
            s += tx(gx, 59 + a * 31, AW.DAYS[a].slice(0, 2).toUpperCase(), "m f");
            order.forEach((h, j) => {
              const v = row[h];
              s += rc(gx + 42 + j * 17, 38 + a * 31, 15.5, 28, v > 0 ? color : C.cell, v > 0 ? `opacity="${r1(0.1 + 0.9 * Math.sqrt(v / mxv))}"` : "");
            });
          });
          s += tx(gx, 22, label, "m " + (color === C.you ? "y" : "a"));
          [[6, "6 AM"], [12, "noon"], [18, "6 PM"], [0, "12 AM"]].forEach(([h, lab]) => {
            const j = (h - h0 + 24) % 24;
            s += ln(gx + 42 + j * 17 + 7.75, 256, gx + 42 + j * 17 + 7.75, 262, C.dim) + tx(gx + 42 + j * 17 + 7.75, 284, lab, "c so");
          });
          return s;
        };
        const grids = pn("By weekday and hour", "", svg(W, 290,gridOf(R.byWeekdayHour.prompts, C.you, 0, "PROMPTS") + gridOf(R.byWeekdayHour.tokens, C.ag, 472, "TOKENS")));

        // two calendars
        const dow0 = (new Date(Date.UTC(yr, 0, 1)).getUTCDay() + 6) % 7;
        const last = doy(L.meta.dataThrough);
        const cp = 17;
        const cx = 8;
        const cal = (vals, color, y0) => {
          const mxv = AW.max(vals) || 1;
          let s = "";
          for (let i = 0; i < vals.length; i++) {
            const col = Math.floor((i + dow0) / 7);
            const row = (i + dow0) % 7;
            const v = vals[i];
            if (i > last) s += rc(cx + col * cp + 0.5, y0 + row * cp + 0.5, cp - 3, cp - 3, "none", `stroke="${C.ln}"`);
            else s += rc(cx + col * cp, y0 + row * cp, cp - 2, cp - 2, v > 0 ? color : C.cell, v > 0 ? `opacity="${r1(0.14 + 0.86 * Math.sqrt(v / mxv))}"` : "");
          }
          return s;
        };
        const colOf = (i) => Math.floor((i + dow0) / 7);
        const y1 = 36;
        const y2 = 36 + 7 * cp + 44;
        let c = cal(R.byDay.prompts, C.you, y1) + cal(R.byDay.tokens, C.ag, y2);
        for (let m = 0; m < 12; m++) c += tx(cx + colOf(monthStart(yr, m)) * cp, y1 + 7 * cp + 26, M3[m], "m f");
        c += tx(cx, 22, "PROMPTS", "m y") + tx(cx, y2 + 7 * cp + 26, "TOKENS", "m a");
        const st = R.currentStreak || R.longestStreak;
        if (st) {
          const xa2 = cx + colOf(doy(st.from)) * cp;
          const xb2 = cx + (colOf(doy(st.to)) + 1) * cp - 2;
          c += ln(xa2, y1 - 6, xb2, y1 - 6, C.hot, 2.5) + ln(xa2, y1 - 11, xa2, y1 - 1, C.hot, 2.5) + ln(xb2, y1 - 11, xb2, y1 - 1, C.hot, 2.5);
          c += tx(Math.max(xa2 - 12, 330), 22, `${st.days}-day streak`, "h e b");
        }
        const bt = R.biggestDaysByTokens[0];
        if (bt) {
          const i = doy(bt.date);
          const bx = cx + colOf(i) * cp;
          const by = y2 + ((i + dow0) % 7) * cp;
          c += rc(bx - 2, by - 2, cp + 2, cp + 2, "none", `stroke="${C.hot}" stroke-width="2.5"`) + ln(bx + cp / 2, by + cp + 2, bx + cp / 2, y2 + 7 * cp + 8, C.hot, 1.5);
          c += tx(Math.max(bx + cp + 4, 380), y2 + 7 * cp + 26, `${AW.date(bt.date)} · ${AW.short(bt.tokens)} tokens`, "h e b");
        }
        const cals = pn("Day by day", "", svg(W, y2 + 7 * cp + 36, c));
        // when the agents' hour is within 10% of their top hour at your peak, neither hour is the peak
        const flat = R.byHour.tokens[hp] >= R.byHour.tokens[ht] * 0.9;
        const line =
          hp === ht
            ? `You and <b class="a">the agents</b> both peak at <b>${hourName(hp)}</b>.`
            : `<b class="y">You</b> peak at <b>${hourName(hp)}</b>; <b class="a">the agents</b> ${flat ? "are as busy at" : "peak at"} <b>${hourName(ht)}</b>.`;
        const body =
          `<div class="rd"><div class="kk">Your typical day</div>
            <div class="fg" style="font-size:${t12(R.firstPrompt.time)[0].length + t12(R.lastPrompt.time)[0].length > 9 ? 138 : 150}px;margin-bottom:8px">${t12(R.firstPrompt.time)[0]}<span class="ap">${t12(R.firstPrompt.time)[1]}</span><i class="to"></i>${t12(R.lastPrompt.time)[0]}<span class="ap">${t12(R.lastPrompt.time)[1]}</span></div>
            <p class="ln">${line}</p></div>` +
          clock +
          grids +
          cals +
          `<div class="row">
            ${tile("ACTIVE DAYS", AW.n(R.activeDays), `of ${AW.n(last + 1)}`, "y")}
            ${tile("LONGEST BREAK", R.longestBreak ? `${R.longestBreak.days} d` : "0 d", R.longestBreak ? `${AW.date(R.longestBreak.from)} to ${AW.date(R.longestBreak.to)}` : "", "y")}
            ${tile("WEEKENDS", AW.pct(d.records.weekendShare), "of prompts", "y")}
            ${tile("10 PM TO 5 AM", AW.pct(d.records.nightShare), "of prompts", "y")}
          </div>`;
        return frame(d, 5, "Rhythm", body);
      },
    },

    // 6. parallel and delegation
    {
      id: "scale",
      topic: "scale",
      also: [],
      title: "Parallel and delegation",
      metrics: ["peak sessions live at once", "most live at once, by month", "agents started by agents, by month", "sessions live in each minute of the busiest hours, by who started them and by model", "agents started by agents, all year", "jobs sent to another lab", "share of responses from agent-started sessions"],
      method: "A session is live while its events are 5 minutes or less apart; the sessions of one thread count as one. Each square is one session live at the busiest moment of that month. The bars under the line count the agents that other agents started in that month. The lower chart is the three hours around the busiest moment of the year. Its height in each minute is the number of sessions live in that minute, lightly smoothed: the sessions that you started are at the bottom, and the sessions that agents started are above them, by model. Agents sent to another lab are agents of a model from another company than the model that started them.",
      render(d, o) {
        const L = d.lab;
        const P = L.parallel;
        const D = L.delegation;
        const pj = namer(o);
        if (!P.peak) return frame(d, 6, "Scale", head("Sessions live at once", "1", "", "No parallel work recorded."));

        // each month: a crowd of the sessions live at once (up), the agents that agents started (down)
        const mb = P.maxByMonth;
        const sp = D.byMonth;
        const cw = W / 12;
        // a very high peak gets flatter squares, so the crowd keeps its height
        const rows = Math.ceil(Math.max(1, AW.max(mb)) / 2);
        const pitch = Math.min(28, 236 / rows);
        const sq = 24;
        const sqh = Math.max(2, pitch - Math.max(1, pitch * 0.15));
        const base = 40 + rows * pitch + 8;
        const dn = 170;
        const smax = AW.max(sp) || 1;
        const pk = mb.indexOf(AW.max(mb));
        let g = tx(0, 22, "MOST LIVE AT ONCE", "m i");
        mb.forEach((v, i) => {
          const x0 = i * cw + (cw - (2 * sq + 4)) / 2;
          const hot = i === pk;
          for (let k = 0; k < v; k++) g += rc(x0 + (k % 2) * (sq + 4), base - 8 - (Math.floor(k / 2) + 1) * pitch + (pitch - sqh), sq, sqh, hot ? C.hot : C.ink, `opacity="${hot ? 1 : 0.78}"`);
          if (v) g += tx(i * cw + cw / 2, base - 8 - Math.ceil(v / 2) * pitch - 6, String(v), "m c s26 " + (hot ? "h b" : "so"));
          const h = sp[i] > 0 ? Math.max(2, (sp[i] / smax) * dn) : 0;
          g += rc(i * cw + 12, base + 30, cw - 24, h, C.ag, `opacity="${sp[i] === smax ? 1 : 0.7}"`);
          if (sp[i] > 0) g += tx(i * cw + cw / 2, base + 30 + h + 28, AW.n(sp[i]), "m c " + (sp[i] === smax ? "a b" : "so"));
          g += tx(i * cw + cw / 2, base + 22, M1[i], "m f c");
        });
        g += ln(0, base + 0.5, W, base + 0.5, "#33414F");
        g += tx(W, base + 30 + dn + 66, "AGENTS STARTED BY AGENTS", "m a e");
        const months = pn("Each month", "", svg(W, base + 30 + dn + 72, g));

        // the busiest hours as one mass: the sessions live in each minute, yours at the bottom and
        // the agent-started ones above them, split by model
        const win = P.window;
        let flows = "";
        if (win && win.sessions && win.sessions.length) {
          const N = Math.round(win.minutes);
          const live = (keep) => {
            const out = [];
            for (let t = 0; t <= N; t++) {
              // the sessions of one thread share a row and count once
              const rowsLive = new Set();
              win.sessions.forEach((x) => {
                if (keep(x) && x.start <= t + 0.5 && x.end >= t - 0.5) rowsLive.add(x.row);
              });
              out.push(rowsLive.size);
            }
            return out;
          };
          const cnt = new Map();
          win.sessions.filter((x) => x.isSubagent).forEach((x) => cnt.set(x.model, (cnt.get(x.model) || 0) + 1));
          const mods = [...cnt].sort((a, b) => b[1] - a[1]).map((m) => m[0]);
          const topM = mods.slice(0, 4);
          const vend = new Map(L.tokens.byModel.map((m) => [m.label, m.vendor]));
          const lay = [{ name: "you started", col: C.you, vals: live((x) => !x.isSubagent) }]
            .concat(topM.map((m) => ({ name: m, col: mcol(m, vend.get(m) || ""), vals: live((x) => x.isSubagent && x.model === m) })))
            .concat(mods.length > topM.length ? [{ name: "other models", col: C.slate, vals: live((x) => x.isSubagent && !topM.includes(x.model)) }] : []);
          const ease = (v) => v.map((y, t) => 0.2 * (v[t - 1] ?? y) + 0.6 * y + 0.2 * (v[t + 1] ?? y));
          lay.forEach((l) => (l.vals = ease(l.vals)));
          const tot = lay[0].vals.map((_, t) => AW.sum(lay.map((l) => l.vals[t])));
          const vmax = Math.max(P.peak.count, AW.max(tot)) || 1;
          const x0 = 44;
          const top = 26;
          const ch = 400;
          const X = (t) => x0 + (t / N) * (W - x0);
          const Y = (v) => top + ch - (v / vmax) * ch;
          let f = "";
          const gs = vmax > 60 ? 20 : vmax > 24 ? 10 : 5;
          for (let v = gs; v <= vmax; v += gs) f += ln(x0, Y(v) + 0.5, W, Y(v) + 0.5, C.grid) + tx(x0 - 10, Y(v) + 8, String(v), "m f e");
          const acc = tot.map(() => 0);
          lay.forEach((l) => {
            const lower = acc.map((a, t) => [X(t), Y(a)]);
            l.vals.forEach((v, t) => (acc[t] += v));
            const upper = acc.map((a, t) => [X(t), Y(a)]);
            f += `<path d="${smooth(upper)}${smooth(lower.reverse()).replace(/^M/, "L")}Z" fill="${l.col}" stroke="${C.bg}" stroke-width=".8"/>`;
          });
          f += ln(x0, top + ch + 0.5, W, top + ch + 0.5, "#33414F");
          const [fh, fm] = win.fromTime.split(":").map(Number);
          const clock = (min) => {
            const m = (fh * 60 + fm + Math.round(min)) % 1440;
            return t12(`${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`).join(" ");
          };
          for (let t = 0; t <= N; t += 30) f += ln(X(t), top + ch, X(t), top + ch + 8, C.faint) + (t % 60 ? "" : tx(X(t), top + ch + 34, clock(t), "m f " + (t === 0 ? "" : t >= N ? "e" : "c")));
          const pt = tot.indexOf(AW.max(tot));
          f += ln(X(pt), Y(tot[pt]), X(pt), top + ch, C.hot, 1.5, `stroke-dasharray="3 5"`) + dot(X(pt), Y(tot[pt]), 7, C.hot);
          f += tx(X(pt) + (pt > N * 0.7 ? -14 : 14), Y(tot[pt]) + 4, `${t12(P.peak.time).join(" ")} · ${P.peak.count} live`, "h b s24 halo" + (pt > N * 0.7 ? " e" : ""));
          const legend = lay.map((l) => `<i style="background:${l.col}"></i>${esc(l.name)}`).join("");
          flows = pn(`The busiest ${Math.round(win.minutes / 60)} hours`, AW.date(P.peak.date), `<div class="lg">${legend}</div>` + svg(W, top + ch + 42, f));
        }

        const tiles = `<div class="row">
          ${tile("ALL YEAR", AW.n(D.spawns), "agents started by agents", "a")}
          ${tile("TO ANOTHER LAB", AW.n(D.crossVendor), `${AW.pct(D.crossVendor / Math.max(1, D.spawns), 1)} of them`, "h")}
          ${tile("AGENT-STARTED", AW.pct(D.subagentResponseShare), "of all responses", "a")}
        </div>`;
        const sub = P.peak.subagents;
        const body =
          head(
            "Sessions live at once",
            String(P.peak.count),
            `${AW.date(P.peak.date)},<br>${t12(P.peak.time).join(" ")}`,
            sub ? `<b class="a">${sub} of them</b> ${sub === 1 ? "was an agent" : "were agents"} that other agents started.` : `<b class="y">You</b> started all of them yourself.`,
            200,
          ) +
          months +
          flows +
          tiles;
        return frame(d, 6, "Scale", body);
      },
    },
    // 7. endurance
    {
      id: "endurance",
      topic: "endurance",
      also: [],
      title: "The endurance panel",
      metrics: ["longest run", "how many runs lasted longer than x", "top six runs with details", "hours of agent work with no human input", "stops by hand"],
      method: "A run starts at a prompt, or at an answer that you clicked, and ends at the first silence of more than 15 minutes, so an idle open session adds nothing. The agents below a session count in its tool calls. The chart shows how many runs lasted longer than each length, on two logarithmic scales. Hours that the agents worked alone are the sum of all runs. A stop by hand is you stopping an agent in the middle of a run.",
      render(d, o) {
        const L = d.lab;
        const T = L.tasks;
        const pj = namer(o);
        const top = T.longest || [];
        if (!top.length) return frame(d, 7, "Endurance", head("Longest run", "0m", "", "No runs recorded."));
        // survival curve on two log axes
        const x0 = 84;
        const x1 = W - 26;
        const y0 = 26;
        const y1 = 520;
        const xmin = 0.5;
        const xmax = Math.max(700, top[0].minutes * 1.25);
        const ymin = 0.35;
        const ymax = Math.max(10000, T.turns * 1.25);
        const X = (m) => x0 + (Math.log(Math.max(m, xmin) / xmin) / Math.log(xmax / xmin)) * (x1 - x0);
        const Y = (n) => y1 - (Math.log(n / ymin) / Math.log(ymax / ymin)) * (y1 - y0);
        let g = "";
        [1, 10, 100, 1000].forEach((n) => (g += ln(x0, Y(n), x1, Y(n), C.grid) + tx(x0 - 10, Y(n) + 8, AW.n(n), "m f e")));
        g += ln(x0, Y(T.turns), x1, Y(T.turns), C.grid) + tx(x0 - 10, Y(T.turns) + 8, AW.n(T.turns), "m i e");
        [[1, "1m"], [10, "10m"], [30, "30m"], [60, "1h"], [180, "3h"], [540, "9h"], [1440, "24h"]].filter(([m]) => m < xmax).forEach(([m, lab]) => (g += ln(X(m), y0, X(m), y1, C.grid) + tx(X(m), y1 + 30, lab, "m f c")));
        g += ln(x0, y1 + 0.5, x1, y1 + 0.5, "#33414F");
        // the points with a label
        const agg = [
          [T.medianMinutes, T.turns * 0.5, `half finish in ${Math.round(T.medianMinutes * 60)}s`],
          [30, T.over30, `${AW.n(T.over30)} over 30m`],
          [60, T.over60, `${AW.n(T.over60)} over 1h`],
          [180, T.over180, `${AW.n(T.over180)} over 3h`],
        ].filter((p) => p[0] > 0 && p[1] > 0);
        const tail = top.map((t, i) => [t.minutes, i + 1]).sort((a, b) => a[0] - b[0]);
        const pts = agg.map((p) => [p[0], p[1]]).concat([[T.p90Minutes, T.turns * 0.1], [10, T.over10]], tail).filter((p) => p[0] > 0 && p[1] > 0).sort((a, b) => a[0] - b[0] || b[1] - a[1]);
        if (!pts.length) pts.push([xmin, 1]);
        const dpath = pts.map((p, i) => `${i ? "L" : "M"}${r1(X(p[0]))},${r1(Y(p[1]))}`).join("");
        g += `<path d="M${x0},${r1(Y(T.turns))}L${dpath.slice(1)}V${y1}H${x0}Z" fill="${C.ag}" opacity=".09"/>`;
        g += ln(x0, Y(T.turns), X(pts[0][0]), Y(pts[0][1]), C.ag, 2, `stroke-dasharray="3 5" opacity=".7"`);
        g += `<path d="${dpath}" fill="none" stroke="${C.ag}" stroke-width="2.5" stroke-linejoin="round"/>`;
        tail.forEach((p) => (g += dot(X(p[0]), Y(p[1]), p[1] === 1 ? 7 : 4, p[1] === 1 ? C.hot : C.ag)));
        let taken = -1; // the right end of the last label above the line
        agg.forEach((p) => {
          const fits = X(p[0]) + 14 + p[2].length * 10.8 < x1 && X(p[0]) + 14 > taken;
          if (fits) taken = X(p[0]) + 14 + p[2].length * 10.8;
          g += dot(X(p[0]), Y(p[1]), 5, C.bg, `stroke="${C.ink}" stroke-width="2"`) + (fits ? tx(X(p[0]) + 14, Y(p[1]) - 8, p[2], "i halo") : tx(X(p[0]) - 14, Y(p[1]) + 30, p[2], "i e halo"));
        });
        const curve = pn("Runs longer than", "", svg(W, y1 + 36, g));

        // the longest runs
        const list = top.slice(0, 6);
        const bx = 216;
        const bwid = W - bx;
        const rp = 100;
        let q = tx(W, 22, "TOOL CALLS", "m f e");
        list.forEach((t, i) => {
          const y = 28 + i * rp;
          const col = i === 0 ? C.hot : C.ag;
          q += tx(0, y + 38, String(i + 1), "m f") + tx(40, y + 38, AW.dur(t.minutes), "m s30 b " + (i === 0 ? "h" : "i"));
          const wd = (t.minutes / (top[0].minutes || 1)) * bwid;
          q += rc(bx, y + 10, bwid, 34, C.cell) + rc(bx, y + 10, wd, 34, col, i === 0 ? "" : `opacity=".85"`);
          const when = `${AW.date(t.date)}, ${t.start} to ${t.end}`;
          if (wd > 330) q += tx(bx + 12, y + 35, when, "b k");
          else q += tx(bx + wd + 12, y + 35, when, "so");
          q += tx(40, y + 76, [esc(t.model), t.project && pj(t.project)].filter(Boolean).join(" · "), "") + tx(W, y + 76, AW.n(t.toolCalls), "m so e");
        });
        const runs = pn(list.length > 1 ? `The ${list.length} longest runs` : "The longest run", "", svg(W, 28 + list.length * rp - 10, q));
        const I = L.interrupts;
        const gauges = `<div class="row">
          ${tile("AGENTS WORKED ALONE", `${AW.n(T.totalHours)} h`, `${L.leverage.turnHoursPerActiveDay} h per active day`, "a")}
          ${tile("RUNS OVER 10 MIN", AW.n(T.over10), `${AW.pct(T.over10 / Math.max(1, T.turns))} of all runs`, "a")}
          ${tile("STOPPED BY HAND", AW.n(I.total), `${I.perHundredPrompts} per 100 prompts`, "y")}
        </div>`;
        const t = top[0];
        const body =
          head("Longest run", AW.dur(t.minutes).replace(" ", "&thinsp;"), "", `One <b class="y">${t.click ? "click on an answer" : `${AW.n(t.promptWords)}-word prompt`}</b> kept <b class="a">${esc(t.model)}</b> working with nobody typing.`, 214) +
          curve +
          runs +
          gauges;
        return frame(d, 7, "Endurance", body);
      },
    },

    // 8. tools
    {
      id: "tools",
      topic: "tools",
      also: [],
      title: "The tools panel",
      metrics: ["tool calls", "calls and failure rate by kind", "top shell programs", "commits, pushes and pull requests by month", "lines added and files edited", "MCP servers", "web searches"],
      method: "A tool call is one call of a tool by an agent. A shell command can run several programs, so the program counts add up to more than the shell calls. A commit is a shell command that holds \"git commit\", and a push is one that holds \"git push\". A pull request counts when a session was tied to it. Lines are counted only where the store keeps the diff of an edit. In the git rows the bars of each row are scaled to its own largest month.",
      render(d, o) {
        const L = d.lab;
        const T = L.tools;
        const K = L.code;
        // kinds and failures
        const err = new Map(T.errorsByKind.map((e) => [e.name, e]));
        const kinds = T.byKind.slice(0, 10);
        const kmax = AW.max(kinds.map((k) => k.n)) || 1;
        const emax = Math.max(0.08, AW.max(kinds.map((k) => (err.get(k.name) || {}).rate || 0)));
        const kname = { mcp: "MCP" };
        const kp = 40;
        let g = tx(742, 22, "FAILED", "m f");
        kinds.forEach((k, i) => {
          const y = 32 + i * kp;
          const wd = Math.max(2, (k.n / kmax) * 380);
          const e = err.get(k.name) || { rate: 0 };
          g += tx(0, y + 27, kname[k.name] || esc(k.name), "i s24") + rc(120, y + 6, wd, 26, C.ag, `opacity="${i === 0 ? 1 : 0.8}"`);
          g += tx(120 + wd + 10, y + 27, `${AW.n(k.n)}${i === 0 ? ` · ${AW.pct(k.n / T.total)}` : ""}`, "m so");
          g += rc(742, y + 6, 96, 26, C.cell) + rc(742, y + 6, Math.max(1.5, (e.rate / emax) * 96), 26, C.hot, `opacity="${e.rate > 0.03 ? 1 : 0.6}"`) + tx(W, y + 27, AW.pct(e.rate, 1), "m e " + (e.rate > 0.03 ? "h" : ""));
        });
        const kindsP = pn("Calls by kind", "", svg(W, 32 + kinds.length * kp + 2, g));

        // the programs that the shell calls ran
        const sh = T.shell.slice(0, 14);
        const smax = AW.max(sh.map((s) => s.n)) || 1;
        const half = Math.ceil(sh.length / 2);
        const sp = 42;
        let s = "";
        sh.forEach((p, i) => {
          const cxo = i < half ? 0 : 476;
          const y = (i % half) * sp;
          const wd = Math.max(2, (p.n / smax) * 220);
          s += tx(cxo, y + 28, esc(p.name), "m i s24") + rc(cxo + 118, y + 6, wd, 28, C.ag, `opacity="${i === 0 ? 1 : 0.8}"`) + tx(cxo + 118 + wd + 10, y + 28, AW.n(p.n), "m so");
        });
        const shell = pn("Top shell programs", "times run", svg(W, half * sp, s));

        // monthly traces of the git work
        const tr = [
          ["COMMITS", K.commits, K.byMonth.commits],
          ["PUSHES", K.pushes, K.byMonth.pushes],
          ["PULL REQUESTS", K.prs, K.byMonth.prs],
        ];
        const cx0 = 300;
        const cw = (W - cx0) / 12;
        const tp = 100;
        let m = "";
        tr.forEach(([lab, total, vals], i) => {
          const y = 14 + i * tp;
          const mx = AW.max(vals) || 1;
          const pk = vals.indexOf(mx);
          m += tx(0, y + 34, lab, "m") + tx(0, y + 74, AW.n(total), "m i s36 b");
          vals.forEach((v, k) => {
            const h = v > 0 ? Math.max(1.5, (v / mx) * 68) : 0;
            m += rc(cx0 + k * cw + 6, y + 84 - h, cw - 12, h, C.ag, `opacity="${k === pk ? 1 : 0.55}"`);
          });
          m += ln(cx0, y + 84.5, W, y + 84.5, "#33414F");
          // a row with no count has no peak month to name
          if (pk < 0) m += "";
          else if (pk >= 6) m += tx(cx0 + 6, y + 56, `${AW.MONTHS[pk]}: ${AW.n(mx)}`, "m so");
          else m += tx(W, y + 56, `${AW.MONTHS[pk]}: ${AW.n(mx)}`, "m so e");
        });
        m += monthAxis(cx0, 14 + tr.length * tp + 18, W - cx0);
        const months = pn("Git, month by month", "", svg(W, 14 + tr.length * tp + 22, m));
        const mcp = (T.byKind.find((k) => k.name === "mcp") || {}).n || 0;
        const gauges = `<div class="row">
          ${tile("LINES ADDED", AW.n(K.linesAdded), `${AW.n(K.filesEdited)} files edited`, "a")}
          ${tile("MCP SERVERS", AW.n(T.mcpServers), `${AW.pct(mcp / (T.total || 1))} of all calls`, "a")}
          ${tile("WEB SEARCHES", AW.n(T.web.search), `${AW.n(T.web.fetch)} page fetches`, "a")}
        </div>`;
        const body =
          head("Tool calls", AW.n(T.total), "", `That is <b class="a">${Math.round(T.perPrompt)} ${pl(Math.round(T.perPrompt), "call")}</b> for each prompt, and ${T.errorRate > 0 ? `<b class="h">1 in ${Math.round(1 / T.errorRate)}</b>` : "none"} failed.`, 196) +
          kindsP +
          shell +
          months +
          gauges;
        return frame(d, 8, "Tools", body);
      },
    },

    // 9. voice
    {
      id: "voice",
      topic: "voice",
      also: [],
      title: "Prompt length and your words",
      metrics: ["average prompt length, first and last month", "average prompt length by month", "the 6 most used words of the year", "the 6 most used whole prompts", "the most used word of each month and the next two", "words typed", "please and thanks", "questions", "swears"],
      method: "Counted over typed prompts of 2,000 words or fewer; longer prompts are pastes. A month counts when it has 50 typed prompts or more. The most used words leave out common words (the, and, please). A whole prompt is a prompt of four words or fewer that you sent more than once, counted as the same text each time. The word of a month is the word you used most that month, after common words (the, and, please) and the words that rank in the top 20 of half the months or more, such as a name you type every day. A word is the word of one month only: when it would win again, the next word takes its place. The number in a cell is how many times you used the word that month. Agent words are output tokens times 0.75.",
      render(d, o) {
        const L = d.lab;
        const V = L.voice;
        const act = V.byMonth.typed.map((n, i) => (n >= 50 ? i : -1)).filter((i) => i >= 0);
        if (!act.length) return frame(d, 9, "Voice", head("Words you typed", AW.n(V.words), "", "Too few prompts for a month by month view."));
        const a = act[0];
        const b = act[act.length - 1];
        const av = V.byMonth.avgWords;

        // the average prompt, month by month
        const x0 = 0;
        const cw = W / 12;
        const ch = 190;
        const top = 46;
        const vmax = Math.max(...act.map((i) => av[i])) * 1.12 || 1;
        const Y = (v) => top + ch - (v / vmax) * ch;
        let g = "";
        const pts = act.map((i) => [x0 + (i + 0.5) * cw, Y(av[i])]);
        g += ln(0, Y(V.avgWords), W, Y(V.avgWords), C.ink, 1, `stroke-dasharray="2 6" opacity=".55"`) + tx(0, Y(V.avgWords) - 10, `year: ${Math.round(V.avgWords)}`, "m f halo");
        g += `<path d="${pts.map((p, k) => `${k ? "L" : "M"}${r1(p[0])},${r1(p[1])}`).join("")}L${r1(pts[pts.length - 1][0])},${top + ch}L${r1(pts[0][0])},${top + ch}Z" fill="${C.you}" opacity=".1"/>`;
        g += `<path d="${pts.map((p, k) => `${k ? "L" : "M"}${r1(p[0])},${r1(p[1])}`).join("")}" fill="none" stroke="${C.you}" stroke-width="3.5" stroke-linejoin="round"/>`;
        act.forEach((i, k) => {
          const ends = k === 0 || k === act.length - 1;
          g += ln(pts[k][0], pts[k][1], pts[k][0], top + ch, C.grid) + dot(pts[k][0], pts[k][1], ends ? 9 : 5.5, ends ? C.you : C.bg, ends ? "" : `stroke="${C.you}" stroke-width="3"`);
          g += tx(pts[k][0], pts[k][1] - 18, String(Math.round(av[i])), "m c " + (ends ? "y b s30" : "i s24") + " halo");
        });
        for (let i = 0; i < 12; i++) g += tx(x0 + (i + 0.5) * cw, top + ch + 34, M3[i], "m f c");
        g += ln(0, top + ch + 0.5, W, top + ch + 0.5, "#33414F");
        const length = pn("Words in an average prompt", "month by month", svg(W, top + ch + 42, g));

        // the most used words on one side, the most used whole prompts on the other
        const colW = (W - 48) / 2;
        const rh = 60;
        const side = (items, x, title) => {
          const mx = items.length ? items[0].n : 1;
          let out = tx(x, 22, title, "m so");
          items.forEach((w, i) => {
            const y = 34 + i * rh;
            out += tx(x, y + 34, String(i + 1), "m f") + tx(x + 44, y + 36, esc(w.name), (i < 3 ? "y b" : "i b") + " s30") + tx(x + colW, y + 36, AW.n(w.n), "m e s24 " + (i < 3 ? "y" : "so"));
            out += rc(x + 44, y + 46, colW - 44, 5, C.cell) + rc(x + 44, y + 46, Math.max(3, (w.n / mx) * (colW - 44)), 5, C.you, `opacity="${i < 3 ? 1 : 0.55}"`);
          });
          return out;
        };
        const tw = (V.topWords || []).slice(0, 6);
        const tp = (V.favorites || []).slice(0, 6);
        const rows = Math.max(tw.length, tp.length);
        const topw = rows ? pn("Most used", "all year, times typed", svg(W, 34 + rows * rh, side(tw, 0, "WORDS") + side(tp, colW + 48, "WHOLE PROMPTS"))) : "";

        // the word of each month, as a calendar
        const used = new Set();
        const cells = V.monthTop || [];
        const cellW = (W - 24) / 3;
        const cellH = 134;
        let c = "";
        for (let i = 0; i < 12; i++) {
          const x = (i % 3) * (cellW + 12);
          const y = Math.floor(i / 3) * (cellH + 12);
          const m = cells[i];
          const pick = m ? m.words.find((w) => !used.has(w.word)) : null;
          if (!pick) {
            c += rc(x + 0.5, y + 0.5, cellW - 1, cellH - 1, "none", `stroke="${C.ln}" stroke-dasharray="4 5"`) + tx(x + 16, y + 34, M3[i], "m f");
            continue;
          }
          used.add(pick.word);
          const rest = m.words.filter((w) => w !== pick).slice(0, 2);
          const size = Math.min(50, Math.floor((cellW - 32) / (pick.word.length * 0.56)));
          c += rc(x, y, cellW, cellH, C.cell) + rc(x, y, cellW, 4, C.you, `opacity=".85"`);
          c += tx(x + 16, y + 36, M3[i], "m so") + tx(x + cellW - 16, y + 36, AW.n(pick.n), "m y e");
          c += tx(x + 16, y + 40 + size, esc(pick.word), "y b", `style="font-size:${size}px"`);
          c += tx(x + 16, y + cellH - 16, rest.map((w) => esc(w.word)).join(" · "), "f");
        }
        const cal = pn("Word of the month", "most used, each word once", svg(W, 4 * cellH + 36, c));
        const gauges = `<div class="row">
          ${tile("WORDS TYPED", AW.n(V.words), `${AW.n(L.leverage.wordsFromAgents / Math.max(1, L.leverage.wordsTyped))} back for each one`, "y")}
          ${tile("SAID PLEASE", AW.n(V.please), `thanks: ${AW.n(V.thanks)}`, "y")}
          ${tile("QUESTIONS", AW.pct(V.questionShare), `${AW.n(V.questions)} prompts`, "y")}
          ${tile("SWEARS", AW.n(V.swears), V.swears ? `1 every ${AW.n(V.typedPrompts / V.swears)} prompts` : "", "y")}
        </div>`;
        const body =
          length +
          topw +
          cal +
          gauges;
        return frame(d, 9, "Voice", body);
      },
    },

    // 10. the share card: the whole year on one screen
    {
      id: "share",
      topic: "share",
      also: ["identity"],
      title: "The year on one card",
      metrics: ["identity title", "prompts", "list-price equivalent", "tokens", "active days and streak", "longest run", "sessions live at once", "agents started by agents", "words typed", "tool calls", "the year day by day", "top model each week", "top harness, model and project", "prompts by hour"],
      method: "The title comes from ten fixed rules that score your own numbers; the highest score wins. The dollar value is an estimate at API list prices and a lower bound, not a bill. The strip shows prompts (up) and tokens (down) for each day; the band under it is the model with the most tokens in each week. The hour chart is the share of the year's prompts in each hour, with the day starting at 5 AM.",
      render(d, o) {
        const L = d.lab;
        const yr = L.meta.year;
        const R = L.rhythm;
        const A = d.archetype || { name: "", line: "" };
        const lr = (L.tasks.longest || [])[0];
        const peak = L.parallel.peak;
        const st = R.longestStreak;
        const big = (label, fig, sub, cls) => `<div class="tl"><div class="tl-l">${label}</div><div class="tl-f ${cls}" style="font-size:66px">${fig}</div><div class="tl-s">${sub}</div></div>`;
        const grid = pn(
          `${yr} in numbers`,
          "",
          `<div class="six">
            ${big("PROMPTS", AW.n(d.totals.prompts), `${Math.round(d.totals.prompts / Math.max(1, R.activeDays))} per active day`, "y")}
            ${big("AT API LIST PRICES", L.cost.byModel.length ? AW.usd(L.cost.usd) : "none", L.cost.byModel.length ? "at least. not your bill." : "no public price", "a")}
            ${big("TOKENS", AW.short(L.tokens.total), `${AW.short(L.leverage.tokensPerPrompt)} per prompt`, "a")}
            ${big("ACTIVE DAYS", AW.n(R.activeDays), st ? `${st.days}-day streak` : "", "y")}
            ${big("LONGEST RUN", lr ? AW.dur(lr.minutes) : "0m", lr && lr.click ? "from one click" : "from one prompt", "a")}
            ${big("LIVE AT ONCE", peak ? String(peak.count) : "1", pl(peak ? peak.count : 1, "session"), "a")}
            ${big("AGENT-STARTED", AW.n(L.delegation.spawns), "agents", "a")}
            ${big("WORDS TYPED", AW.short(L.voice.words), "by you", "y")}
            ${big("TOOL CALLS", AW.short(L.tools.total), "by the agents", "a")}
          </div>`,
        );
        // the year: prompts up, tokens down, and the model that led each week under it
        const up = 112;
        const dn = 96;
        const S = yearStrip(d, W, up, dn, 8 + up);
        let s = S.g + ln(0, 8 + up + 0.5, W, 8 + up + 0.5, "#33414F");
        const by = 8 + up + dn + 14;
        s += leaderBand(d, S.dx, by, 40);
        for (let m = 0; m < 12; m++) s += tx(monthStart(yr, m) * S.dx + 2, by + 40 + 94, M3[m], "m f");
        const strip = pn("Day by day", `<i style="background:${C.you}"></i>prompts<i style="background:${C.ag}"></i>tokens`, svg(W, by + 40 + 100, s));

        // the share of prompts in each hour, with the parts of the day
        const h0 = L.meta.dayStartHour || 5;
        const order = Array.from({ length: 24 }, (_, j) => (j + h0) % 24);
        const pT = AW.sum(R.byHour.prompts) || 1;
        const ps = order.map((h) => R.byHour.prompts[h] / pT);
        const pm = AW.max(ps) || 1;
        const hw = 560;
        const sw = hw / 24;
        let hgr = "";
        PARTS.forEach(([a, b, name], k) => {
          const xa = (a - h0) * sw;
          const xb = (b - h0) * sw;
          hgr += rc(xa, 0, xb - xa - 2, 26, k === 3 ? "#0F1A2A" : C.cell) + tx((xa + xb) / 2, 19, name, "m f c", `style="font-size:16px"`);
        });
        ps.forEach((v, j) => (hgr += rc(j * sw + 2, 150 - (v / pm) * 112, sw - 4, (v / pm) * 112, C.you, `opacity="${order[j] === R.peakHours.prompts ? 1 : 0.6}"`)));
        hgr += ln(0, 150.5, hw, 150.5, "#33414F");
        [[6, "6 AM"], [12, "noon"], [18, "6 PM"], [0, "midnight"]].forEach(([h, lab]) => {
          const j = (h - h0 + 24) % 24;
          hgr += tx((j + 0.5) * sw, 176, lab, "c");
        });
        const tops = (label, value, sub) => `<div style="margin-bottom:14px"><div class="tl-l">${label}</div><div style="font-size:34px;font-weight:600;color:${C.ink};white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${value}</div><div class="tl-s">${sub}</div></div>`;
        const th = d.harnesses[0];
        const tm = L.tokens.byModel[0];
        const tp = L.projects.list[0];
        const day = `<div class="row">
          ${pn("Prompts by hour", "", svg(hw, 182, hgr), "flex:0 0 auto")}
          ${pn(
            "Top of the year",
            "",
            tops("HARNESS", th ? esc(th.name) : "", th ? `${AW.pct(th.share)} of prompts` : "") +
              tops("MODEL", tm ? esc(tm.label) : "", tm ? `${AW.pct(tm.share)} of tokens` : "") +
              tops("PROJECT", tp ? AW.project(tp.name, 0, o) : "none", tp ? `${AW.n(tp.prompts)} ${pl(tp.prompts, "prompt")}` : ""),
          )}
        </div>`;
        const body =
          `<div class="rd"><div class="kk">You are</div>
            <div class="idn" style="font-size:${A.name.length > 15 ? 104 : 124}px">${esc(A.name)}</div>
            <p class="ln"><b>${esc(A.line)}</b></p></div>` +
          grid +
          strip +
          day;
        return frame(d, 10, "Share", body);
      },
    },
  ];

  // every card gives a model the same color
  for (const s of screens) {
    const draw = s.render;
    s.render = (d, o) => (paint(d), draw(d, o));
  }

  (window.AW_ALTS = window.AW_ALTS || []).push({
    id: "telemetry-2",
    name: "Telemetry II",
    lens: "Instrument panels: every card is a set of dense, dark charts.",
    pitch: "The card set of the tool.",
    tags: { family: "instrument", look: "dark technical", density: "dense", lead: "all-round", tone: "calm" },
    fonts: "https://fonts.googleapis.com/css2?family=Martian+Mono:wdth,wght@75..112.5,100..800&family=Saira:wdth,wght@50..125,100..900&display=swap",
    css:
      css +
      `.aw-telemetry-2 .lg{font-family:'Saira',sans-serif;font-stretch:87.5%;font-size:22px;color:${C.soft};margin:-2px 0 6px;white-space:nowrap}
.aw-telemetry-2 .lg i{display:inline-block;width:14px;height:14px;margin:0 7px 0 16px}
.aw-telemetry-2 .lg i:first-child{margin-left:0}
.aw-telemetry-2 .fg .ap{font-size:.3em;letter-spacing:.02em;font-weight:500;color:var(--soft);margin:0 0 .14em .08em;align-self:flex-end}`,
    screens,
  });
})();
