// turns raw model ids into one canonical id, a short label and a vendor.

export interface ModelInfo {
  id: string;
  label: string;
  vendor: string;
}

const cache = new Map<string, ModelInfo>();

export function modelInfo(raw: string): ModelInfo {
  const hit = cache.get(raw);
  if (hit) return hit;
  let id = raw.toLowerCase().trim();
  // drop provider prefixes, bracket tags, date stamps and effort suffixes
  id = id.replace(/^(us\.|eu\.|apac\.|global\.)?(anthropic|openai|google|xai)\./, "").replace(/^([\w.-]+\/)+/, "");
  id = id.replace(/\[.*?\]/g, "");
  id = id.replace(/[-@]20\d{6}(-v\d+(:\d+)?)?$/, "");
  id = id.replace(/-preview(-\d{2}-\d{2,4})?$/, "");
  id = id.replace(/-(none|minimal|low|medium|high|xhigh|max|ultra|thinking|fast|preview|latest)$/g, "");
  id = id.replace(/-(none|minimal|low|medium|high|xhigh|max|ultra|thinking|fast)$/g, "");

  // apps write the version of one model in different ways: gpt-6-3-astra and gpt-6.3-astra,
  // claude-4.5-haiku and claude-haiku-4-5. use the form of the vendor, so one model counts once
  if (/^claude-/.test(id)) id = id.replace(/(\d)\.(\d)/g, "$1-$2").replace(/^claude-(\d+(?:-\d+)?)-([a-z]+)$/, "claude-$2-$1");
  else id = id.replace(/^((?:[a-z]+-)*[a-z]*\d+)-(\d{1,2})(?=-|$)/, "$1.$2");

  let vendor = "Other";
  if (/claude|opus|sonnet|haiku|fable|mythos/.test(id)) vendor = "Anthropic";
  else if (/^(gpt|o\d|codex|chatgpt)/.test(id)) vendor = "OpenAI";
  else if (/gemini/.test(id)) vendor = "Google";
  else if (/grok/.test(id)) vendor = "xAI";
  else if (/^swe-|devin/.test(id)) vendor = "Cognition";
  else if (/composer|cursor/.test(id)) vendor = "Cursor";

  let label = id;
  if (vendor === "Anthropic") {
    // claude-opus-5-5 -> Opus 5.5
    label = id
      .replace(/^claude-/, "")
      .replace(/-(\d+)-(\d+)$/, " $1.$2")
      .replace(/-(\d+)$/, " $1")
      .replace(/-/g, " ");
  } else if (vendor === "OpenAI") {
    label = id.replace(/^gpt-/, "GPT-").replace(/-/g, " ").replace(/^GPT /, "GPT-");
  } else {
    label = id.replace(/-(\d+)-(\d+)\b/, " $1.$2").replace(/-/g, " ");
  }
  label = label.replace(/\b[a-z]/g, (c) => c.toUpperCase()).replace(/^(Gpt|Glm|Swe)\b/, (w) => w.toUpperCase());

  const info = { id, label, vendor };
  cache.set(raw, info);
  cache.set(id, info);
  return info;
}

/** t3 provider driver -> a display name */
export function vendorOfProvider(provider: string): string {
  const p = provider.toLowerCase();
  if (p.includes("claude")) return "Claude";
  if (p.includes("codex")) return "Codex";
  if (p.includes("cursor")) return "Cursor";
  if (p.includes("devin")) return "Devin";
  if (p.includes("antigravity")) return "Antigravity";
  if (p.includes("opencode")) return "OpenCode";
  if (p.includes("grok")) return "Grok";
  return "Other";
}
