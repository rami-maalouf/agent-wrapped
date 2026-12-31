# Agent Wrapped

Your year with coding agents, across every harness, as ten cards you can share.

![five cards from the sample data](docs/preview.jpg)

Agent Wrapped reads the history that each agent harness keeps on your machine, counts it, and builds one HTML file. It can count all your machines in one page. Nothing is sent to any service. The page makes no network calls.

The ten cards:

1. **Overview**: prompts you typed, the year day by day, your models and your projects.
2. **Burn**: your tokens, and what they cost at public API list prices (an estimate, not your bill).
3. **Stack**: each harness week by week, and the tokens of each model as one shape over the year.
4. **Projects**: where the work went, how heavy the prompts of each project were, and each machine's share.
5. **Rhythm**: your typical day, each hour of the day, and the calendar of the year.
6. **Scale**: the most sessions live at once, month by month, and the busiest three hours.
7. **Endurance**: the longest runs from one prompt.
8. **Tools**: tool calls by kind, shell programs and git.
9. **Voice**: prompt length over the year, your most used words and prompts, and the word of each month.
10. **Share**: the whole year on one card, and the one thing your agents say you need to do.

## Run it

You need [Bun](https://bun.sh). Then one command:

```bash
bunx github:rami-maalouf/agent-wrapped
```

It reads your history, writes `agent-wrapped-<year>/index.html` in the folder you are in, and opens it. The year is this year, and in January it is the year that just ended.

```bash
bunx github:rami-maalouf/agent-wrapped --year 2025   # a different year
bunx github:rami-maalouf/agent-wrapped --demo        # invented sample data, safe to show anyone
bunx github:rami-maalouf/agent-wrapped --help        # every option
```

You ran it before and you still get the old cards? `bunx` keeps the copy it downloaded first. Name the release to get the new one:

```bash
bunx github:rami-maalouf/agent-wrapped#v0.3.3
```

In the page: the arrow keys move between cards, `S` saves the card as a 1080 x 1920 image, `N` hides the names of your projects and machines, and "the numbers" explains how each number was counted.

## More than one machine

Your agents also run on a second Mac, a Linux box or a server? One page can count them all. Active days, streaks and parallel sessions are computed from all machines together, so they are correct, and the projects card shows how much of the work ran on each machine. A machine that could not be read is named in the terminal and in the page.

```bash
bunx github:rami-maalouf/agent-wrapped fleet
```

`fleet` does three things:

1. **It finds your machines.** It reads your ssh config, asks Tailscale, and looks on the local network. It tests how each machine can be read.
2. **It asks you.** You see the list and you mark the machines that are yours. No machine is read before you say yes.
3. **It counts.** A machine that accepts ssh from this one is read directly. A machine that does not gets one line to run on it, and it sends its own counts back with Tailscale.

The tool installs nothing and changes no setting. If Tailscale is off, it asks before it turns it on, and it turns it off again after.

To let an agent do all of it, paste this into the agent you use. The agent runs the steps itself and asks you only to confirm the machine list:

```text
Run `bunx github:rami-maalouf/agent-wrapped fleet --agent` and follow the steps it prints.
```

The parts also work alone:

```bash
bunx github:rami-maalouf/agent-wrapped discover                  # only list the machines and how each can be read
bunx github:rami-maalouf/agent-wrapped --ssh mini --ssh me@box   # read machines over ssh
bunx github:rami-maalouf/agent-wrapped export --send my-laptop   # on another machine: send its counts with Tailscale
bunx github:rami-maalouf/agent-wrapped --inbox                   # take the counts that machines sent
bunx github:rami-maalouf/agent-wrapped export                    # no ssh, no Tailscale: write a .awr file to move by hand
bunx github:rami-maalouf/agent-wrapped --with mini.awr           # count that file
```

Each machine needs Bun. Each machine reduces its own history before anything moves: an export holds times, counts, model names, tool names, project names, pull request links and the single words of each prompt in sorted order, and prompts of four words or fewer. It holds no longer prompt, no command lines and no file paths. A session that two machines hold, for example in a synced folder, is counted once.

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

- The tool never opens credential files, and it sends nothing to any service. With `--ssh` and `--send` it uses your own ssh or your own tailnet to move counts between your own machines, and nothing else.
- `discover` and `fleet` read `~/.ssh/config` for host names, and they try a connection to each machine they find. They read nothing on a machine before you confirm it.
- A `.awr` export file is private. Move it only between your own machines, and delete it when the page is built.
- `wrapped.json`, written next to the page, holds counts, model names, project names, single words and very short repeated prompts (four words or fewer). It holds no other prompt text.
- The page shows the real names of your projects and machines. Press `N` to hide them before you save a card to post: each name becomes a stand-in such as "Project A". Check a card before you post it: the voice card shows the words and the short prompts you type most.

## Limits

- Tested on macOS, and on one Linux server for Claude Code, Codex and T3 Code. The collectors were written against one person's stores, so a different setup can give a wrong or empty count for a harness. Please open an issue with the harness name and what you saw.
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
- `src/aggregate/`: turns the records into `wrapped.json` (`src/wrapped.ts`). `lab.ts` counts what the cards draw, and `cost.ts` holds the price list. `merge.ts` holds the rules that stop T3 Code and the native stores from counting the same work twice. `digest.ts` reduces a prompt or a shell line to the facts that are counted.
- `src/discover.ts`: finds the other machines and tests how each can be read.
- `src/fleet.ts`: the export file and the rules that combine several machines. `--ssh` runs the git tag `v<version>` on the other machine, so each release needs its tag. To test `--ssh` with code that is not published, set `AGENT_WRAPPED_REMOTE` to the command that runs your copy on the other machine.
- `src/site/`: the page. `deck.js` draws the ten cards from the data with the helpers in `kit.js`, and `app.ts` is the shell around them. Cards are drawn at 1080 x 1920 and scaled to the window, so saved images are exact.
- `src/demo.ts`: invented records for the demo. They go through the same counting code as real history.
- `tools/shots.py`: takes pictures of every card through the page's own export (needs Playwright).

## License

MIT. The fonts (Saira, Martian Mono) are embedded in the page under the SIL Open Font License.
