# Looped

Your year with coding agents, across every harness, as a story of cards you can share.

Looped reads the history that each agent harness keeps on your machine, counts it, and builds one HTML file. Nothing is uploaded. The page makes no network calls.

## Run it

```bash
bun install
bun run src/cli.ts --open          # this year, your real data -> out/index.html
bun run src/cli.ts --year 2026     # a given year
bun run src/cli.ts --demo --out out/demo   # invented sample data, safe to publish
```

In the page: arrows move, `S` saves the card as a 1080 x 1920 image, `N` shows or hides project names, "the numbers" explains how each number was counted.

## What it reads

| Harness | Store |
|---|---|
| Claude Code | `~/.claude/projects`, `~/.claude/history.jsonl` |
| Codex | `~/.codex` (sqlite state and rollout files) |
| Cursor | editor state and `~/.cursor` transcripts |
| Antigravity | `~/.gemini/antigravity-cli` and T3's Antigravity folder |
| Gemini CLI | `~/.gemini/tmp` |
| Devin | `~/.local/share/devin/cli/sessions.db` |
| OpenCode | `~/.local/share/opencode/opencode.db` |
| T3 Code | `~/.t3/userdata` (threads, runs, delegations, pull requests) |

Every store is opened read-only. A missing store is skipped.

## How it is built

- `src/collect/<harness>.ts`: one collector per harness. Each returns the same normalized records (`src/types.ts`).
- `src/aggregate/`: mixes the records into `wrapped.json` (`src/wrapped.ts`). `merge.ts` holds the rules that stop T3 Code and the native stores from counting the same work twice.
- `src/site/`: the page. Cards are drawn at 1080 x 1920 and scaled to the window, so saved images are exact.
- `src/demo.ts`: invented data for the public demo.
- `tools/shots.py`: takes pictures of every card through the page's own export (needs Playwright).

## Privacy

`wrapped.json` holds counts, model names, project names, single words and very short repeated prompts (four words or fewer). It holds no other prompt text. Project names are hidden in the page until you show them.
