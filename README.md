# Agent Wrapped

Your year with coding agents, across every harness, as a story of cards you can share.

![five cards from the sample data](docs/preview.jpg)

Agent Wrapped reads the history that each agent harness keeps on your machine, counts it, and builds one HTML file. It can count all your machines in one page. Nothing is sent to any service. The page makes no network calls.

## What you need

- macOS or Linux. Windows is not supported.
- [Bun](https://bun.sh). If `bun --version` prints nothing, install it and open a new terminal:

  ```bash
  curl -fsSL https://bun.sh/install | bash
  ```

- History from at least one harness in the table under "What it reads". A machine with no history still gets a page, with one card that says so.

## One machine

Open a terminal in any folder and run:

```bash
bunx github:rami-maalouf/agent-wrapped
```

That is the whole setup. The first run downloads the tool, so it takes a few seconds more. The tool reads each harness, prints one line for each, writes `agent-wrapped-<year>/index.html` in the folder you are in, and opens it in your browser:

```text
read  claude-code  1204 prompts, 8310 responses, 9877 tool calls  (1.4s)
read  codex        386 prompts, 10952 responses, 12730 tool calls  (3.1s)
none  gemini-cli   0 prompts, 0 responses, 0 tool calls  (0.0s)
...
wrote /Users/you/agent-wrapped-2026/index.html
counted on this machine. nothing was uploaded.
```

In the page: the arrow keys move between cards, `S` saves the card as a 1080 x 1920 image, `N` shows or hides project names, and "the numbers" explains how each number was counted.

```bash
bunx github:rami-maalouf/agent-wrapped --year 2025   # a different year
bunx github:rami-maalouf/agent-wrapped --demo        # invented sample data, safe to show anyone
bunx github:rami-maalouf/agent-wrapped --no-open     # write the page, do not open it
bunx github:rami-maalouf/agent-wrapped --help        # every option
```

If it says "no prompts from 2026", it also names the other years that your history holds, when there are any. Run it again with that `--year`.

## Several machines

Your agents also run on a second Mac, a Linux box or a server? One page can count them all. Active days, streaks and parallel sessions are computed from all machines together, so they are correct, and a "fleet" card shows where the work ran.

### 1. Get each machine ready

Choose the **build machine**: the one where you will look at the page. Every machine that you count, the build machine too, needs Bun and access to GitHub, because each one runs the tool on its own history.

Then each other machine needs one way to give its counts to the build machine. Choose one way for each machine:

| Way | What it needs | Check it on the build machine |
|---|---|---|
| ssh | You can log in from the build machine with a key, with no password prompt | `ssh <host> true` returns with no question |
| Tailscale | Tailscale runs on that machine and on the build machine, signed in to the same account | `tailscale status` lists both machines |
| A file | Nothing more. You move one file by hand (AirDrop, USB stick, `scp`) | - |

ssh is the easiest: the build machine reads the other machine by itself. Use Tailscale for a machine that refuses ssh, such as a Mac with Remote Login off. Use a file when no network path connects the two machines.

### 2. Run `fleet` on the build machine

```bash
bunx github:rami-maalouf/agent-wrapped fleet
```

`fleet` does three things:

1. **It finds your machines.** It reads your ssh config, asks Tailscale, and looks on the local network. It tests how each machine can be read.
2. **It asks you.** You see the list and you mark the machines that are yours. No machine is read before you say yes.
3. **It counts.** A machine that accepts ssh is read directly. A machine that does not gets one line to run on it. You run that line on the machine. With Tailscale, the counts come back by themselves and you press enter on the build machine. Without Tailscale, the line writes a file: you move it to the build machine and type its path.

The tool installs nothing and changes no setting. If Tailscale is off, it asks before it turns it on, and it turns it off again after.

To see the list without counting anything, run `bunx github:rami-maalouf/agent-wrapped discover`. Each machine shows the reason it can or cannot be read, and the exact line or option to use:

```text
this machine: my-laptop

can be counted from here now:
  homeserver         ssh works. it has 4 agent history folders  [ssh config]
      add to the build:  --ssh homeserver

can send its counts, when this one line runs on it:
  my-mac-mini        it answers, but it does not accept an ssh key from this machine  [tailscale, local network]
      bunx github:rami-maalouf/agent-wrapped#v0.2.4 export --year 2026 --name my-mac-mini --send my-laptop
      then add to the build:  --inbox
```

### Or let an agent do it

Paste this into the agent you use on the build machine. The agent runs every step itself, also on the other machines when it can reach them, and asks you only to confirm the machine list:

```text
Run `bunx github:rami-maalouf/agent-wrapped fleet --agent` and follow the steps it prints.
```

### Or do each step by hand

Run the same version on every machine. The lines that `fleet` and `discover` print already name it (for example `#v0.2.4`). `bunx github:rami-maalouf/agent-wrapped --version` prints the version you run.

**ssh.** On the build machine, add `--ssh` once for each machine:

```bash
bunx github:rami-maalouf/agent-wrapped --ssh homeserver --ssh me@10.0.0.5
```

**Tailscale.** On the other machine, send its counts to the build machine. Use the build machine's name from `tailscale status`:

```bash
bunx github:rami-maalouf/agent-wrapped export --send my-laptop
```

Then on the build machine, take what was sent:

```bash
bunx github:rami-maalouf/agent-wrapped --inbox
```

**A file.** On the other machine:

```bash
bunx github:rami-maalouf/agent-wrapped export   # writes agent-wrapped-<year>-<machine>.awr
```

Move the file to the build machine, then:

```bash
bunx github:rami-maalouf/agent-wrapped --with agent-wrapped-2026-my-mac-mini.awr
```

The ways mix in one command: `--ssh homeserver --inbox --with old-laptop.awr`.

### If a machine is not counted

The build machine prints one line for each machine it could not count: `not counted: <machine>: <reason>`. The page is still built from the other machines.

| Reason | What to do |
|---|---|
| `bun is not installed on this machine` | Install Bun on that machine. |
| `Permission denied` | That machine does not accept an ssh key from the build machine. Add your key there, or use Tailscale or a file for it. |
| `no machine has sent its counts yet` | Run the `export --send` line on the other machine first, then build again. |
| `tailscale is not installed on this machine` | Install Tailscale on both machines, or use a file. |
| `it holds 2025: export it again with --year 2026` | The year on both machines must be the same. |
| `the export has format ...` | The machines ran different versions. Use the line with `#v<version>` that the build machine printed. |

### What moves between machines

Each machine reduces its own history before anything moves: an export holds times, counts, model names, tool names, project names, pull request links and the single words of each prompt in sorted order. It holds no prompt sentences, no command lines and no file paths. A session that two machines hold, for example in a synced folder, is counted once.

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
- Project names are hidden in the page until you press `N`. Check a card before you post it: the "your voice" card shows the words you type most.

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
- `src/aggregate/`: turns the records into `wrapped.json` (`src/wrapped.ts`). `merge.ts` holds the rules that stop T3 Code and the native stores from counting the same work twice. `digest.ts` reduces a prompt or a shell line to the facts that are counted.
- `src/discover.ts`: finds the other machines and tests how each can be read.
- `src/fleet.ts`: the export file and the rules that combine several machines. `--ssh` runs the git tag `v<version>` on the other machine, so each release needs its tag. To test `--ssh` with code that is not published, set `AGENT_WRAPPED_REMOTE` to the command that runs your copy on the other machine.
- `src/site/`: the page. Cards are drawn at 1080 x 1920 and scaled to the window, so saved images are exact.
- `src/demo.ts`: invented data for the demo.
- `tools/shots.py`: takes pictures of every card through the page's own export (needs Playwright).

## License

MIT. The fonts (Big Shoulders Display, Fraunces, DM Mono) are embedded in the page under the SIL Open Font License.
