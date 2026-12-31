// list-price equivalent of the year's tokens: what the same tokens cost at the vendors'
// public api prices. it is not what the person paid, and it is a lower bound:
// - prices are today's list prices, in usd for each million tokens
// - long-prompt tiers and fast modes cost more, and are not applied
// - anthropic cache writes use the 5 minute price (the lower one)
// - codex records no cache writes, so openai write cost is zero here
// - a model with no public price is left out, and its token share is reported

export const PRICE_SOURCES = [
  { vendor: "Anthropic", url: "https://platform.claude.com/docs/en/about-claude/pricing" },
  { vendor: "OpenAI", url: "https://platform.openai.com/docs/pricing" },
];
export const PRICES_READ_ON = "2026-12-31";

/** usd for each million tokens: input, output, cache read, cache write */
const PRICES: Record<string, [number, number, number, number]> = {
  "claude-opus-5-6": [4, 20, 0.2, 5],
  "claude-opus-5-5": [4, 20, 0.2, 5],
  "claude-opus-5": [5, 25, 0.5, 6.25],
  "claude-opus-4-8": [5, 25, 0.5, 6.25],
  "claude-mythos-5-2": [8, 40, 0.2, 10],
  "claude-fable-5-2": [8, 40, 0.2, 10],
  "claude-fable-5-1": [10, 50, 0.25, 12.5],
  "claude-fable-5": [10, 50, 1, 12.5],
  "claude-sonnet-5-6": [2, 10, 0.1, 2.5],
  "claude-sonnet-5-5": [2, 10, 0.1, 2.5],
  "claude-haiku-5-5": [0.1, 0.5, 0.01, 0.125],
  "claude-haiku-4-5": [1, 5, 0.1, 1.25],
  "gpt-6.3-astra": [8, 40, 0.4, 10],
  "gpt-6-3-astra": [8, 40, 0.4, 10],
  "gpt-6-astra": [10, 50, 1, 12.5],
  "gpt-6-sol": [2, 10, 0.2, 2.5],
  "gpt-6.1-sol": [2, 10, 0.1, 2.5],
  "gpt-6-1-sol": [2, 10, 0.1, 2.5],
  "gpt-6.2-astra": [8, 40, 0.4, 10],
  "gpt-6.2-sol": [2, 10, 0.1, 2.5],
  "gpt-6.1-terra": [1, 5, 0.05, 1.25],
  "gpt-6-luna": [0.1, 0.5, 0.01, 0.125],
  "gpt-5.6-terra": [2, 12, 0.2, 2.5],
  "gpt-5.6-luna": [0.2, 1.2, 0.02, 0.25],
  "gpt-5.6-sol": [5, 30, 0.5, 6.25],
  "gpt-5.5": [5, 30, 0.5, 0],
  "gpt-5.4": [2.5, 15, 0.25, 0],
  "gpt-5.3-codex": [1.75, 14, 0.175, 0],
  "gpt-5.2": [1.75, 14, 0.175, 0],
};

interface ModelTokens {
  id: string;
  label: string;
  vendor: string;
  total: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

const usd = (n: number) => Math.round(n * 100) / 100;

export function listPriceCost(byModel: ModelTokens[], byMonthModel: { series: { id: string; values: number[] }[] }, totalTokens: number) {
  const priced = byModel
    .filter((m) => PRICES[m.id])
    .map((m) => {
      const [pi, po, pr, pw] = PRICES[m.id]!;
      const input = (m.input / 1e6) * pi;
      const output = (m.output / 1e6) * po;
      const cacheRead = (m.cacheRead / 1e6) * pr;
      const cacheWrite = (m.cacheWrite / 1e6) * pw;
      const total = input + output + cacheRead + cacheWrite;
      return { id: m.id, label: m.label, vendor: m.vendor, usd: usd(total), input: usd(input), output: usd(output), cacheRead: usd(cacheRead), cacheWrite: usd(cacheWrite), usdPerMillion: m.total ? usd(total / (m.total / 1e6)) : 0, tokens: m.total };
    })
    .sort((a, b) => b.usd - a.usd);
  const total = priced.reduce((s, m) => s + m.usd, 0);
  const pricedTokens = priced.reduce((s, m) => s + m.tokens, 0);
  // by month: each model's month tokens at that model's average price for the year. an approximation
  const byMonth = Array.from({ length: 12 }, () => 0);
  for (const s of byMonthModel.series) {
    const m = priced.find((p) => p.id === s.id);
    if (!m || !m.tokens) continue;
    s.values.forEach((v, k) => (byMonth[k] = (byMonth[k] ?? 0) + (v / m.tokens) * m.usd));
  }
  const sum = (key: "input" | "output" | "cacheRead" | "cacheWrite") => usd(priced.reduce((s, m) => s + m[key], 0));
  return {
    usd: usd(total),
    byModel: priced,
    byKind: { input: sum("input"), output: sum("output"), cacheRead: sum("cacheRead"), cacheWrite: sum("cacheWrite") },
    byVendor: [...new Set(priced.map((m) => m.vendor))].map((v) => ({ vendor: v, usd: usd(priced.filter((m) => m.vendor === v).reduce((s, m) => s + m.usd, 0)) })).sort((a, b) => b.usd - a.usd),
    byMonthApprox: byMonth.map(usd),
    pricedTokenShare: totalTokens ? Math.round((pricedTokens / totalTokens) * 10000) / 10000 : 0,
    unpriced: byModel.filter((m) => !PRICES[m.id] && m.total > 0).map((m) => m.label),
    lowerBound: true,
    pricesReadOn: PRICES_READ_ON,
    sources: PRICE_SOURCES,
  };
}
