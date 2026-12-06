// svg charts, drawn in card pixels (the card is 1080 wide). each returns an svg string.

export const HARNESS_COLOR: Record<string, string> = {
  "claude-code": "var(--orange)",
  codex: "var(--blue)",
  cursor: "var(--yellow)",
  antigravity: "var(--violet)",
  "gemini-cli": "var(--pink)",
  devin: "var(--green)",
  opencode: "var(--grey)",
};

// warm inks for one lab, cool inks for the other, so the era chart reads as a tug of war
const VENDOR_INKS: Record<string, string[]> = {
  Anthropic: ["var(--orange)", "var(--yellow)", "var(--pink)", "#c2380f", "#ffd9a0"],
  OpenAI: ["var(--blue)", "var(--green)", "#8fa2ff", "#0b6b8f", "#a8e6d4"],
  Google: ["var(--violet)", "#b9a8ff"],
  xAI: ["var(--paper)", "var(--grey)"],
  Cognition: ["var(--green)", "#a8e6d4"],
  Cursor: ["var(--grey)", "var(--paper)"],
  Other: ["var(--grey)", "var(--paper)"],
};
export function inkFor(items: { vendor: string }[]): string[] {
  const used: Record<string, number> = {};
  return items.map((it) => {
    const inks = VENDOR_INKS[it.vendor] ?? VENDOR_INKS.Other!;
    const i = used[it.vendor] ?? 0;
    used[it.vendor] = i + 1;
    return inks[i % inks.length]!;
  });
}

const f = (n: number) => Math.round(n * 10) / 10;

/** the year as a ring: one tick per day, longer when the day was busier, colored by the day's top harness. */
export function yearRing(prompts: number[], topHarness: (string | null)[], o: { size: number; inner: number; len: number; lastDay: number; animate?: boolean }): string {
  const c = o.size / 2;
  const max = Math.max(1, ...prompts);
  const n = prompts.length;
  const sw = ((2 * Math.PI * o.inner) / n) * 0.62;
  let out = "";
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2 - Math.PI / 2;
    const v = prompts[i]!;
    const future = i > o.lastDay;
    const len = v > 0 ? 10 + Math.sqrt(v / max) * o.len : 5;
    const x1 = c + Math.cos(a) * o.inner;
    const y1 = c + Math.sin(a) * o.inner;
    const x2 = c + Math.cos(a) * (o.inner + len);
    const y2 = c + Math.sin(a) * (o.inner + len);
    const color = v > 0 ? (HARNESS_COLOR[topHarness[i] ?? ""] ?? "var(--fg)") : "var(--fg)";
    const op = v > 0 ? 1 : future ? 0.14 : 0.32;
    out += `<line ${o.animate ? `class="tick" style="--d:${i * 4}"` : ""} x1="${f(x1)}" y1="${f(y1)}" x2="${f(x2)}" y2="${f(y2)}" stroke="${color}" stroke-width="${f(sw)}" opacity="${op}"/>`;
  }
  // month marks inside the ring
  const months = ["J", "F", "M", "A", "M", "J", "J", "A", "S", "O", "N", "D"];
  let day = 0;
  const lens = [31, n === 366 ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  for (let m = 0; m < 12; m++) {
    const a = ((day + lens[m]! / 2) / n) * Math.PI * 2 - Math.PI / 2;
    const r = o.inner - 30;
    out += `<text x="${f(c + Math.cos(a) * r)}" y="${f(c + Math.sin(a) * r)}" font-size="${f(o.size * 0.024)}" font-weight="500" fill="var(--fg)" opacity=".6" text-anchor="middle" dominant-baseline="central">${months[m]}</text>`;
    day += lens[m]!;
  }
  return `<svg viewBox="0 0 ${o.size} ${o.size}" width="${o.size}" height="${o.size}">${out}</svg>`;
}

/** 24 hours as a dial. midnight at the top. */
export function clock(hours: number[], o: { size: number; inner: number; len: number }): string {
  const c = o.size / 2;
  const max = Math.max(1, ...hours);
  const peak = hours.indexOf(max);
  let out = "";
  for (let h = 0; h < 24; h++) {
    const a0 = ((h + 0.08) / 24) * Math.PI * 2 - Math.PI / 2;
    const a1 = ((h + 0.92) / 24) * Math.PI * 2 - Math.PI / 2;
    const r1 = o.inner + 14 + (hours[h]! / max) * o.len;
    const p = (r: number, a: number) => `${f(c + Math.cos(a) * r)} ${f(c + Math.sin(a) * r)}`;
    const d = `M${p(o.inner, a0)} L${p(r1, a0)} A${f(r1)} ${f(r1)} 0 0 1 ${p(r1, a1)} L${p(o.inner, a1)} A${o.inner} ${o.inner} 0 0 0 ${p(o.inner, a0)}Z`;
    const night = h >= 22 || h < 5;
    out += `<path class="tick" style="--d:${h * 40}" d="${d}" fill="${h === peak ? "var(--a)" : "var(--fg)"}" opacity="${h === peak ? 1 : night ? 0.55 : 0.92}"/>`;
  }
  const marks: [number, string][] = [[0, "12 AM"], [6, "6 AM"], [12, "NOON"], [18, "6 PM"]];
  for (const [h, label] of marks) {
    const a = (h / 24) * Math.PI * 2 - Math.PI / 2;
    const r = o.inner + o.len + 44;
    out += `<text x="${f(c + Math.cos(a) * r)}" y="${f(c + Math.sin(a) * r)}" font-size="24" font-weight="500" letter-spacing="2" fill="var(--fg)" text-anchor="middle" dominant-baseline="central">${label}</text>`;
  }
  return `<svg viewBox="0 0 ${o.size} ${o.size}" width="${o.size}" height="${o.size}">${out}</svg>`;
}

/** the year as halftone dots: one dot per day, in two half-year blocks. bigger dot = busier day. */
export function dotYear(prompts: number[], year: number, o: { width: number; lastDay: number }): string {
  const max = Math.max(1, ...prompts);
  const firstWeekday = (new Date(year, 0, 1).getDay() + 6) % 7;
  const cols = 27;
  const pitch = o.width / cols;
  const rmax = pitch * 0.47;
  const blockH = pitch * 7;
  const gap = 70;
  let out = "";
  const monthNames = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
  const seen = new Set<number>();
  for (let i = 0; i < prompts.length; i++) {
    const week = Math.floor((i + firstWeekday) / 7);
    const row = (i + firstWeekday) % 7;
    const block = week >= cols ? 1 : 0;
    const col = week - block * cols;
    const x = col * pitch + pitch / 2;
    const y0 = block * (blockH + gap) + 34;
    const y = y0 + row * pitch + pitch / 2;
    const v = prompts[i]!;
    const date = new Date(year, 0, 1 + i);
    if (date.getDate() === 1 && !seen.has(date.getMonth()) && col < cols - 1) {
      seen.add(date.getMonth());
      out += `<text x="${f(col * pitch + 2)}" y="${y0 - 12}" font-size="20" font-weight="500" letter-spacing="2" fill="var(--fg)" opacity=".7">${monthNames[date.getMonth()]}</text>`;
    }
    if (v > 0) {
      const r = Math.max(2.6, Math.sqrt(v / max) * rmax);
      out += `<circle class="tick" style="--d:${i * 3}" cx="${f(x)}" cy="${f(y)}" r="${f(r)}" fill="${v === max ? "var(--a)" : "var(--fg)"}"/>`;
    } else {
      out += `<circle cx="${f(x)}" cy="${f(y)}" r="1.6" fill="var(--fg)" opacity="${i > o.lastDay ? 0.15 : 0.4}"/>`;
    }
  }
  const h = blockH * 2 + gap + 40;
  return `<svg viewBox="0 0 ${o.width} ${f(h)}" width="${o.width}" height="${f(h)}">${out}</svg>`;
}

/** model eras as a river that runs down the card. width = responses that week, bands = models. */
export function river(weeks: number[], series: { label: string; vendor: string; values: number[] }[], o: { width: number; height: number }): string {
  const n = weeks.length;
  if (n < 2 || !series.length) return "";
  const inks = inkFor(series);
  // smooth each series a little so one odd week does not make a spike
  const smooth = series.map((s) => s.values.map((_, i) => (s.values[Math.max(0, i - 1)]! + 2 * s.values[i]! + s.values[Math.min(n - 1, i + 1)]!) / 4));
  const totals = weeks.map((_, i) => smooth.reduce((a, s) => a + s[i]!, 0));
  const max = Math.max(1, ...totals);
  const labelW = 96;
  const half = (o.width - labelW) / 2 - 8;
  const cx = labelW + half + 8;
  const y = (i: number) => 16 + (i / (n - 1)) * (o.height - 32);
  // width follows the square root of the week's total, so quiet months stay visible next to loud ones
  const widthOf = (i: number) => (totals[i]! > 0 ? Math.sqrt(totals[i]! / max) * half * 2 : 0);
  // left edge of each band at each week
  const edges: number[][] = [];
  for (let s = 0; s <= series.length; s++) {
    edges.push(weeks.map((_, i) => cx - widthOf(i) / 2 + (totals[i]! > 0 ? (smooth.slice(0, s).reduce((a, v) => a + v[i]!, 0) / totals[i]!) * widthOf(i) : 0)));
  }
  const curve = (xs: number[], reverse: boolean) => {
    const idx = [...Array(n).keys()];
    if (reverse) idx.reverse();
    let d = "";
    idx.forEach((i, k) => {
      if (k === 0) {
        d += `${f(xs[i]!)} ${f(y(i))}`;
        return;
      }
      const p = idx[k - 1]!;
      const my = (y(p) + y(i)) / 2;
      d += ` C${f(xs[p]!)} ${f(my)} ${f(xs[i]!)} ${f(my)} ${f(xs[i]!)} ${f(y(i))}`;
    });
    return d;
  };
  let out = "";
  series.forEach((_, s) => {
    out += `<path class="tick" style="--d:${s * 120}" d="M${curve(edges[s]!, false)} L${curve(edges[s + 1]!, true)}Z" fill="${inks[s]}"/>`;
  });
  // month marks on the left
  const monthNames = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
  let last = -1;
  weeks.forEach((w, i) => {
    const m = new Date(w + 3 * 86_400_000).getMonth();
    if (m !== last) {
      last = m;
      out += `<text x="0" y="${f(y(i) + 8)}" font-size="22" font-weight="500" letter-spacing="2" fill="var(--fg)" opacity=".7">${monthNames[m]}</text>`;
      out += `<line x1="${labelW - 26}" x2="${labelW - 8}" y1="${f(y(i))}" y2="${f(y(i))}" stroke="var(--fg)" stroke-width="2" opacity=".5"/>`;
    }
  });
  return `<svg viewBox="0 0 ${o.width} ${o.height}" width="${o.width}" height="${o.height}">${out}</svg>`;
}

/** who started whom: parent models on the left, child models on the right. */
export function flows(pairs: { from: string; to: string; fromVendor: string; toVendor: string; n: number }[], o: { width: number; height: number }): string {
  if (!pairs.length) return "";
  const sum = (m: Map<string, number>, k: string, n: number) => m.set(k, (m.get(k) ?? 0) + n);
  const left = new Map<string, number>();
  const right = new Map<string, number>();
  const vendor = new Map<string, string>();
  for (const p of pairs) {
    sum(left, p.from, p.n);
    sum(right, p.to, p.n);
    vendor.set(p.from, p.fromVendor);
    vendor.set(p.to, p.toVendor);
  }
  const L = [...left.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
  const R = [...right.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6);
  const total = pairs.reduce((a, p) => a + p.n, 0);
  const pad = 26;
  const nodeW = 22;
  const unit = (o.height - pad * (Math.max(L.length, R.length) - 1)) / total;
  const place = (items: [string, number][]) => {
    const used = items.reduce((a, [, n]) => a + n * unit, 0) + pad * (items.length - 1);
    let yy = (o.height - used) / 2;
    const pos = new Map<string, { y: number; h: number; at: number }>();
    for (const [name, n] of items) {
      pos.set(name, { y: yy, h: Math.max(4, n * unit), at: yy });
      yy += Math.max(4, n * unit) + pad;
    }
    return pos;
  };
  const lp = place(L);
  const rp = place(R);
  const allNames = [...new Set([...L.map((x) => x[0]), ...R.map((x) => x[0])])];
  const inks = inkFor(allNames.map((name) => ({ vendor: vendor.get(name) ?? "Other" })));
  const ink = (name: string) => inks[allNames.indexOf(name)] ?? "var(--fg)";
  const x0 = 250;
  const x1 = o.width - 250;
  let out = "";
  [...pairs]
    .sort((a, b) => b.n - a.n)
    .forEach((p, i) => {
      const a = lp.get(p.from);
      const b = rp.get(p.to);
      if (!a || !b) return;
      const h = Math.max(2.5, p.n * unit);
      const ya = a.at + h / 2;
      const yb = b.at + h / 2;
      a.at += h;
      b.at += h;
      const mx = (x0 + x1) / 2;
      out += `<path class="tick" style="--d:${i * 90}" d="M${x0 + nodeW} ${f(ya)} C${mx} ${f(ya)} ${mx} ${f(yb)} ${x1} ${f(yb)}" fill="none" stroke="${ink(p.from)}" stroke-width="${f(h)}" opacity="${p.fromVendor === p.toVendor ? 0.5 : 0.95}"/>`;
    });
  const label = (name: string, pos: { y: number; h: number }, side: "l" | "r", n: number) => {
    const x = side === "l" ? x0 : x1;
    const tx = side === "l" ? x0 - 18 : x1 + nodeW + 18;
    const anchor = side === "l" ? "end" : "start";
    return `<rect x="${x}" y="${f(pos.y)}" width="${nodeW}" height="${f(pos.h)}" fill="${ink(name)}"/><text x="${tx}" y="${f(pos.y + pos.h / 2 - 6)}" font-family="Big Shoulders" font-weight="900" font-size="40" fill="var(--fg)" text-anchor="${anchor}" dominant-baseline="central" style="font-family:var(--display);text-transform:uppercase">${name}</text><text x="${tx}" y="${f(pos.y + pos.h / 2 + 28)}" font-size="20" fill="var(--fg)" opacity=".7" text-anchor="${anchor}" dominant-baseline="central">${n.toLocaleString("en-US")}</text>`;
  };
  for (const [name, n] of L) out += label(name, lp.get(name)!, "l", n);
  for (const [name, n] of R) out += label(name, rp.get(name)!, "r", n);
  return `<svg viewBox="0 0 ${o.width} ${o.height}" width="${o.width}" height="${o.height}">${out}</svg>`;
}

/** twelve month bars */
export function months(prompts: number[], year: number, o: { width: number; height: number }): string {
  const sums = new Array<number>(12).fill(0);
  prompts.forEach((v, i) => (sums[new Date(year, 0, 1 + i).getMonth()]! += v));
  const max = Math.max(1, ...sums);
  const w = o.width / 12;
  const letters = "JFMAMJJASOND";
  let out = "";
  sums.forEach((v, m) => {
    const h = Math.max(v > 0 ? 6 : 2, (v / max) * (o.height - 40));
    out += `<rect class="tick" style="--d:${m * 60}" x="${f(m * w + 5)}" y="${f(o.height - 40 - h)}" width="${f(w - 10)}" height="${f(h)}" fill="${v === max ? "var(--a)" : "var(--fg)"}"/>`;
    out += `<text x="${f(m * w + w / 2)}" y="${o.height - 8}" font-size="22" font-weight="500" fill="var(--fg)" text-anchor="middle">${letters[m]}</text>`;
  });
  return `<svg viewBox="0 0 ${o.width} ${o.height}" width="${o.width}" height="${o.height}">${out}</svg>`;
}

/** the mark: a ring that does not quite close */
export const LOGO = `<svg viewBox="0 0 34 34"><path d="M17 4a13 13 0 1 0 13 13" fill="none" stroke="currentColor" stroke-width="5"/><circle cx="27.5" cy="7" r="3.4" fill="currentColor"/></svg>`;
