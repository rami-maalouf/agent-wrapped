// reduces a prompt or a shell line to the few facts the aggregator counts.
// the export file for another machine holds these facts, never the text itself.
import { basename } from "node:path";
import type { PromptDigest, ShellDigest } from "../types.ts";
import { STOPWORDS, SWEARS } from "./words.ts";

// slash commands that drive the harness itself. they are not asks to an agent and not skills.
export const BUILTIN = new Set(
  "remote-control branch rate-limit-options usage status resume clear compact model config help exit quit login logout mcp memory fast cost context permissions plugin plugins agents doctor init effort rewind export add-dir ide hooks bug vim terminal-setup release-notes statusline output-style todos tasks bashes upgrade privacy-settings insights stats theme new fork rename feedback copy btw voice sandbox skills workflows loop schedule approvals diff undo mention apps review-settings personality".split(" "),
);
const builtinCommand = (text: string) => {
  const m = text.match(/^\/([a-z][a-z0-9-]*)(\s|$)/i);
  return !!m && BUILTIN.has(m[1]!.toLowerCase());
};

// longer prompts are treated as pasted or agent-written text
export const MAX_TYPED_WORDS = 2000;

export function digestPrompt(text: string): PromptDigest {
  const wc = (text.match(/\S+/g) ?? []).length;
  const d: PromptDigest = { builtin: builtinCommand(text), wc, please: false, thanks: false, question: false, swears: 0, words: [] };
  // a prompt this long is a paste or an agent's brief, not typing: it has no word facts
  if (d.builtin || wc > MAX_TYPED_WORDS) return d;
  const lower = text.toLowerCase();
  d.please = /\b(please|pls|plz)\b/.test(lower);
  d.thanks = /\b(thanks|thank you|thx|ty|appreciate)\b/.test(lower);
  d.question = text.trimEnd().endsWith("?");
  for (const w of lower.match(/[a-z][a-z']{2,}/g) ?? []) {
    if (SWEARS.has(w)) d.swears++;
    if (!STOPWORDS.has(w) && w.length <= 18) d.words.push(w);
  }
  // sorted, so the order of the sentence is gone
  d.words.sort();
  if (wc > 0 && wc <= 4 && text.length <= 40 && !/^[\/$@]/.test(text)) {
    const norm = lower.replace(/[^a-z0-9' ]+/g, " ").replace(/\s+/g, " ").trim();
    if (norm) d.favorite = norm;
  }
  return d;
}

export function digestShell(command: string): ShellDigest {
  return {
    programs: splitCommands(command),
    commit: /\bgit\s+(-\S+\s+)*commit\b/.test(command),
    push: /\bgit\s+(-\S+\s+)*push\b/.test(command),
  };
}

// the programs a shell line runs: "cd x && git status | rg foo" -> git, rg.
// harnesses wrap commands as zsh -lc '...'; heredoc bodies and quoted text are not commands.
const SKIP = new Set(["cd", "echo", "true", "false", "export", "set", "then", "do", "done", "fi", "if", "for", "while", "else", "elif", "sudo", "time", "env", "command", "exec", "source", "printf", "test", "local", "return", "exit", "case", "esac", "function", "in", "wait", "sleep", "unset", "read", "eval", "trap", "shift", "break", "continue", "pushd", "popd", "builtin", "nohup", "timeout", "xargs"]);
function splitCommands(raw: string): string[] {
  let cmd = raw.slice(0, 4000).trim();
  for (let i = 0; i < 2; i++) {
    const m = cmd.match(/^(?:\S*\/)?(?:zsh|bash|sh)\s+-[a-z]*c\s+(['"])([\s\S]*)\1\s*$/);
    if (!m) break;
    cmd = m[1] === '"' ? m[2]!.replace(/\\(["$`\\])/g, "$1") : m[2]!.replace(/'\\''/g, "'");
  }
  const out: string[] = [];
  let word = "";
  let first = true; // the next finished word is a program name
  let quote = "";
  let heredoc = "";
  const take = () => {
    if (first && word) {
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
        word = "";
        return; // an env assignment: the program comes next
      }
      const name = basename(word);
      if (/^[a-z][a-z0-9._+-]{0,24}$/i.test(name) && !SKIP.has(name)) out.push(name);
      if (!SKIP.has(name) || name === "echo" || name === "printf" || name === "export" || name === "cd") first = false;
    }
    word = "";
  };
  const lines = cmd.split("\n");
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li]!;
    if (heredoc) {
      if (line.trim() === heredoc) heredoc = "";
      continue;
    }
    let pending = "";
    for (let i = 0; i < line.length; i++) {
      const c = line[i]!;
      if (quote) {
        if (c === "\\" && quote === '"') i++;
        else if (c === quote) quote = "";
        continue;
      }
      if (c === "'" || c === '"') {
        quote = c;
        first = first && !word ? false : first;
        continue;
      }
      if (c === "#" && !word) break;
      if (c === "<" && line[i + 1] === "<" && line[i + 2] !== "<") {
        const m = line.slice(i).match(/^<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?/);
        if (m) {
          pending = m[1]!;
          i += m[0].length - 1;
          continue;
        }
      }
      if (c === "|" || c === ";" || c === "&" || c === "(" || c === ")" || c === "{" || c === "}" || c === "`") {
        take();
        if (!(c === "&" && line[i - 1] === ">") && !(c === "&" && /[0-9>]/.test(line[i + 1] ?? ""))) first = true;
        continue;
      }
      if (c === " " || c === "\t") {
        take();
        continue;
      }
      word += c;
    }
    take();
    if (pending) heredoc = pending;
    if (!quote) first = true;
  }
  return out;
}
