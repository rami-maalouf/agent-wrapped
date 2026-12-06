# Agent Wrapped

Your year with coding agents, across every harness, as a story of cards you can share.

![five cards from the sample data](docs/preview.jpg)

Agent Wrapped reads the history that each agent harness keeps on your machine, counts it, and builds one HTML file. Nothing is uploaded. The page makes no network calls.

## Run it

You need [Bun](https://bun.sh). Then one command:

```bash
bunx github:rami-maalouf/agent-wrapped
```

It reads your history, writes `agent-wrapped-<year>/index.html` in the folder you are in, and opens it.

```bash
bunx github:rami-maalouf/agent-wrapped --year 2025   # a different year
bunx github:rami-maalouf/agent-wrapped --demo        # invented sample data, safe to show anyone
bunx github:rami-maalouf/agent-wrapped --help        # every option
```

In the page: the arrow keys move between cards, `S` saves the card as a 1080 x 1920 image, `N` shows or hides project names, and "the numbers" explains how each number was counted.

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

Every store is opened read-only. A missing store is skipped. A machine with no history gets one card that says so and shows where the tool looked.

## Privacy

- The tool never opens credential files, and it sends nothing to the network.
- `wrapped.json`, written next to the page, holds counts, model names, project names, single words and very short repeated prompts (four words or fewer). It holds no other prompt text.
- Project names are hidden in the page until you press `N`. Check a card before you post it: the "your voice" card shows the words you type most.

## Limits

- Tested on macOS only. The collectors were written against one machine's stores, so a different setup can give a wrong or empty count for a harness. Please open an issue with the harness name and what you saw.
- Windows is not supported.
- A harness that deletes old history gives a smaller number than the true one. "The numbers" in the page shows the dates that each store still holds.
- Saving a card as an image was checked in Chromium only.

## Work on it

```bash
git clone https://github.com/rami-maalouf/agent-wrapped.git
cd agent-wrapped && bun install
bun run src/cli.ts --out out/real      # your data
bun run demo                           # sample data -> out/demo
bun run typecheck
```

- `src/collect/<harness>.ts`: one collector per harness. Each returns the same normalized records (`src/types.ts`).
- `src/aggregate/`: turns the records into `wrapped.json` (`src/wrapped.ts`). `merge.ts` holds the rules that stop T3 Code and the native stores from counting the same work twice.
- `src/site/`: the page. Cards are drawn at 1080 x 1920 and scaled to the window, so saved images are exact.
- `src/demo.ts`: invented data for the demo.
- `tools/shots.py`: takes pictures of every card through the page's own export (needs Playwright).

## License

MIT. The fonts (Big Shoulders Display, Fraunces, DM Mono) are embedded in the page under the SIL Open Font License.
