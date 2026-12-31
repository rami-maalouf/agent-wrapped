// small helpers shared by every deck of the redesign lab. plain browser javascript.
(function () {
  const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const MONTHS_LONG = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
  const trim = (s) => s.replace(/\.0$/, "");

  const AW = {
    MONTHS,
    MONTHS_LONG,
    DAYS,
    /** escape a string from the data before it joins html or svg */
    esc: (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]),
    /** 11192 -> "11,192" */
    n: (x) => Math.round(Number(x) || 0).toLocaleString("en-US"),
    /** 11192 -> "11.2K", 34069798481 -> "34.1B" */
    short(x) {
      const v = Number(x) || 0;
      const a = Math.abs(v);
      if (a >= 1e9) return trim((v / 1e9).toFixed(a >= 1e10 ? 1 : 2)) + "B";
      if (a >= 1e6) return trim((v / 1e6).toFixed(a >= 1e7 ? 1 : 2)) + "M";
      if (a >= 1e3) return trim((v / 1e3).toFixed(a >= 1e4 ? 1 : 2)) + "K";
      return String(Math.round(v));
    },
    /** 0.369 -> "37%". under one percent -> "<1%" */
    pct(x, digits = 0) {
      const v = (Number(x) || 0) * 100;
      if (v > 0 && v < 1 && digits === 0) return "<1%";
      return v.toFixed(digits) + "%";
    },
    /** 20355.68 -> "$20,356" */
    usd: (x) => "$" + Math.round(Number(x) || 0).toLocaleString("en-US"),
    /** "2026-09-09" -> "Sep 9" */
    date(s) {
      const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s || ""));
      return m ? `${MONTHS[Number(m[2]) - 1]} ${Number(m[3])}` : "";
    },
    /** day of year index (0 = jan 1) -> "Sep 9" */
    dayOfYear(i, year) {
      const t = new Date(Date.UTC(year, 0, 1 + i));
      return `${MONTHS[t.getUTCMonth()]} ${t.getUTCDate()}`;
    },
    /** 13 -> "1 PM", 0 -> "12 AM" */
    hour(h) {
      const k = ((Number(h) % 24) + 24) % 24;
      return `${k % 12 === 0 ? 12 : k % 12} ${k < 12 ? "AM" : "PM"}`;
    },
    /** 543.1 minutes -> "9h 03m", 42 -> "42m", less than half a minute -> "<1m" */
    dur(minutes) {
      const m = Math.round(Number(minutes) || 0);
      if (m < 1) return "<1m";
      return m >= 60 ? `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m` : `${m}m`;
    },
    clamp: (x, lo = 0, hi = 1) => Math.max(lo, Math.min(hi, x)),
    max: (list) => list.reduce((a, b) => Math.max(a, Number(b) || 0), 0),
    sum: (list) => list.reduce((a, b) => a + (Number(b) || 0), 0),
    /** a project name, or a stand-in when names are hidden */
    project(name, i, o) {
      return o && o.names === false ? `Project ${String.fromCharCode(65 + (i % 26))}` : AW.esc(name);
    },
    /** a machine name, or a stand-in when names are hidden. m = an entry of d.machines */
    machine(m, i, o) {
      if (!(o && o.names === false)) return AW.esc(m.name);
      const kind = m.platform === "darwin" ? "Mac" : m.platform === "linux" ? "Linux" : "PC";
      return `${kind} ${String.fromCharCode(65 + (i % 26))}`;
    },
  };
  window.AW = AW;
})();
