// finds the other machines this machine is connected to, and tests how each one can give its
// counts. it reads the ssh config, asks tailscale and looks on the local network. it starts
// nothing, installs nothing and changes no setting: what is missing is reported, not fixed.
import { existsSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";

export type Source = "ssh config" | "tailscale" | "local network";

export interface Found {
  /** the name to show and to use in the page */
  name: string;
  sources: Source[];
  /** names to try with ssh, best first */
  addresses: string[];
  /** the name for "tailscale file cp", when the machine is in the tailnet */
  tailscale?: string;
  os?: string;
  /** false when tailscale says the machine is off */
  online?: boolean;
  /** false when the tailnet lists the machine under another user or a tag */
  mine: boolean;
  /**
   * ssh: this machine can run the export there, with no person.
   * send: something must run one command on that machine, and the file comes back.
   * none: not possible now; `why` says what is missing.
   */
  method: "ssh" | "send" | "none";
  /** the address that worked, for --ssh */
  ssh?: string;
  /** how many agent history folders the machine has, when ssh could look */
  stores?: number;
  /** one plain sentence on the state of the machine */
  why: string;
}

export interface Discovery {
  self: { name: string; tailscale?: string };
  /** stopped: installed, but the person has it off. this tool never starts it without a yes */
  tailscale: "running" | "stopped" | "absent";
  machines: Found[];
  /** things the person may want to know, e.g. tailscale is stopped */
  notes: string[];
}

const norm = (name: string) =>
  name
    .toLowerCase()
    .replace(/\.$/, "")
    .replace(/\.(local|lan|home)$/, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

async function run(cmd: string[], ms: number): Promise<{ out: string; err: string; code: number | null }> {
  try {
    const proc = Bun.spawn(cmd, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const timer = setTimeout(() => proc.kill(), ms);
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    clearTimeout(timer);
    return { out, err, code };
  } catch {
    return { out: "", err: "", code: null };
  }
}

// --- ssh config ------------------------------------------------------------------
// code hosts have ssh entries too, and they are not machines of this person
const NOT_A_MACHINE = /(^|\.)(github|gitlab|bitbucket|codeberg|sr\.ht|azure|visualstudio|amazonaws-codecommit|heroku)\b|^git[.-]/i;

/**
 * the name of this machine. on a mac the network can change what hostname() says
 * (it can read "Mac"), so the name the person gave the machine is used there.
 */
export function localName(): string {
  if (process.platform === "darwin") {
    const r = Bun.spawnSync(["scutil", "--get", "LocalHostName"], { stdout: "pipe", stderr: "ignore" });
    const name = r.exitCode === 0 ? r.stdout.toString().trim() : "";
    if (name) return name;
  }
  return hostname().replace(/\.(local|lan|home)$/i, "");
}

export function sshConfigHosts(home: string): { alias: string; hostName?: string }[] {
  const file = join(home, ".ssh", "config");
  if (!existsSync(file)) return [];
  const out: { alias: string; hostName?: string }[] = [];
  let current: { alias: string; hostName?: string }[] = [];
  for (const raw of readFileSync(file, "utf8").split("\n")) {
    const line = raw.replace(/#.*$/, "").trim();
    const m = line.match(/^(\S+)[\s=]+(.+)$/);
    if (!m) continue;
    const key = m[1]!.toLowerCase();
    if (key === "host") {
      // a pattern such as * or *.corp is a rule, not a machine
      current = m[2]!.split(/\s+/).filter((a) => !/[*?!]/.test(a)).map((alias) => ({ alias }));
      out.push(...current);
    } else if (key === "match") current = [];
    else if (key === "hostname") for (const h of current) h.hostName = m[2]!.trim();
  }
  return out.filter((h) => !NOT_A_MACHINE.test(h.alias) && !NOT_A_MACHINE.test(h.hostName ?? ""));
}

// --- tailscale ---------------------------------------------------------------------
export function tailscaleBin(): string | null {
  const onPath = Bun.which("tailscale");
  if (onPath) return onPath;
  const app = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";
  return existsSync(app) ? app : null;
}

interface Tailnet {
  state: "running" | "stopped" | "absent";
  self?: string;
  peers: { name: string; os: string; online: boolean; mine: boolean }[];
}

async function tailnet(): Promise<Tailnet> {
  const bin = tailscaleBin();
  if (!bin) return { state: "absent", peers: [] };
  const r = await run([bin, "status", "--json"], 6000);
  let s: any;
  try {
    s = JSON.parse(r.out);
  } catch {
    return { state: "absent", peers: [] };
  }
  const short = (dns: unknown) => String(dns ?? "").split(".")[0] ?? "";
  const self = short(s?.Self?.DNSName) || undefined;
  if (s?.BackendState !== "Running") return { state: "stopped", self, peers: [] };
  const peers = Object.values((s.Peer ?? {}) as Record<string, any>)
    // phones and tv boxes run no coding agents
    .filter((p) => !/^(ios|android|tvos)$/i.test(String(p.OS ?? "")))
    .map((p) => ({ name: short(p.DNSName) || norm(String(p.HostName ?? "")), os: String(p.OS ?? ""), online: !!p.Online, mine: p.UserID === s.Self?.UserID && !(p.Tags?.length > 0) }))
    .filter((p) => p.name);
  return { state: "running", self, peers };
}

// --- local network -------------------------------------------------------------------
// machines that announce ssh on the local network (bonjour on a mac, avahi on linux)
async function localNetwork(): Promise<string[]> {
  const hosts: string[] = [];
  if (process.platform === "darwin") {
    const browse = await run(["dns-sd", "-B", "_ssh._tcp", "local."], 1800);
    const names = new Set<string>();
    for (const line of browse.out.split("\n")) {
      const m = line.match(/\s_ssh\._tcp\.\s+(.+)$/);
      if (m && /\sAdd\s/.test(line)) names.add(m[1]!.trim());
    }
    await Promise.all(
      [...names].slice(0, 20).map(async (name) => {
        const r = await run(["dns-sd", "-L", name, "_ssh._tcp", "local."], 1800);
        const m = r.out.match(/can be reached at\s+(\S+?)\.?:\d+/);
        if (m) hosts.push(m[1]!);
      }),
    );
  } else if (Bun.which("avahi-browse")) {
    const r = await run(["avahi-browse", "-rtp", "_ssh._tcp"], 5000);
    for (const line of r.out.split("\n")) {
      const f = line.split(";");
      if (f[0] === "=" && f[6]) hosts.push(f[6]);
    }
  }
  return [...new Set(hosts)];
}

// --- the ssh test -------------------------------------------------------------------
const PROBE =
  'PATH="$HOME/.bun/bin:$HOME/.local/share/mise/shims:/opt/homebrew/bin:/usr/local/bin:$PATH"; b=0; command -v bun >/dev/null 2>&1 && b=1; n=0; for d in .claude .codex .gemini .cursor .t3 .local/share/opencode .local/share/devin; do [ -e "$HOME/$d" ] && n=$((n+1)); done; h=$(scutil --get LocalHostName 2>/dev/null || uname -n); echo "agent-wrapped-probe bun=$b stores=$n host=$h"';

async function trySsh(address: string, trustNew: boolean): Promise<{ ok: boolean; bun?: boolean; stores?: number; host?: string; fail?: "refused" | "unknown key" | "unreachable" }> {
  // tailscale proves which machine answers at a tailnet name, so its first host key can be kept
  const r = await run(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=6", "-o", `StrictHostKeyChecking=${trustNew ? "accept-new" : "yes"}`, address, PROBE], 12_000);
  const m = r.out.match(/agent-wrapped-probe bun=(\d) stores=(\d+) host=(\S*)/);
  if (m) return { ok: true, bun: m[1] === "1", stores: Number(m[2]), host: norm(m[3]!) };
  if (/permission denied/i.test(r.err)) return { ok: false, fail: "refused" };
  if (/host key verification failed|no .* host key is known/i.test(r.err)) return { ok: false, fail: "unknown key" };
  return { ok: false, fail: "unreachable" };
}

export async function discover(home: string): Promise<Discovery> {
  const [net, lan] = await Promise.all([tailnet(), localNetwork()]);
  const notes: string[] = [];
  const selfKeys = new Set([norm(hostname()), norm(localName()), norm(net.self ?? "")].filter(Boolean));
  const self = { name: localName(), tailscale: net.state === "running" ? net.self : undefined };

  const byKey = new Map<string, Found>();
  const add = (key: string, name: string, source: Source): Found | null => {
    if (!key || selfKeys.has(key)) return null;
    let f = byKey.get(key);
    if (!f) byKey.set(key, (f = { name, sources: [], addresses: [], mine: true, method: "none", why: "" }));
    if (!f.sources.includes(source)) f.sources.push(source);
    return f;
  };

  for (const h of sshConfigHosts(home)) {
    // an alias and its real name are one machine: use the real name to match the other sources
    const f = add(norm(h.hostName && !/^[\d.:a-f]+$/i.test(h.hostName) ? h.hostName.split(".")[0]! : h.alias), h.alias, "ssh config") ?? null;
    if (f && !f.addresses.includes(h.alias)) f.addresses.unshift(h.alias);
  }
  for (const p of net.peers) {
    const f = add(norm(p.name), p.name, "tailscale");
    if (!f) continue;
    f.tailscale = p.name;
    f.os = p.os;
    f.online = p.online;
    f.mine = p.mine;
    if (!f.addresses.includes(p.name)) f.addresses.push(p.name);
  }
  for (const host of lan) {
    const f = add(norm(host), host.replace(/\.local$/i, ""), "local network");
    if (f && !f.addresses.includes(host)) f.addresses.push(host);
  }

  if (net.state === "stopped") notes.push("tailscale is installed here but it is stopped. with tailscale on, this machine sees the machines of your tailnet, and they can send their counts here with no ssh key.");

  // what each machine that ssh reached calls itself
  const ownName = new Map<string, string>();
  await Promise.all(
    [...byKey].map(async ([key, f]) => {
      if (f.online === false && f.sources.length === 1) {
        f.why = "it is off or not connected";
        return;
      }
      const fails = new Set<string>();
      for (const address of f.addresses) {
        const r = await trySsh(address, address === f.tailscale);
        if (r.ok) {
          f.stores = r.stores;
          if (r.host) ownName.set(key, r.host);
          if (r.bun) {
            f.method = "ssh";
            f.ssh = address;
            f.why = r.stores ? `ssh works. it has ${r.stores} agent history ${r.stores === 1 ? "folder" : "folders"}` : "ssh works, but it has no agent history";
          } else {
            f.why = "ssh works, but bun is not installed on it (https://bun.sh)";
          }
          return;
        }
        fails.add(r.fail!);
      }
      // no ssh: the machine can still send its own counts when something runs one command on it
      const canSend = !!f.tailscale && f.online !== false && net.state === "running";
      f.method = fails.has("refused") || fails.has("unknown key") || canSend ? "send" : "none";
      f.why = fails.has("refused")
        ? "it answers, but it does not accept an ssh key from this machine"
        : fails.has("unknown key")
          ? "it answers, but this machine never connected to it with ssh"
          : canSend
            ? "ssh does not reach it, but it is in your tailnet"
            : "this machine cannot reach it now";
    }),
  );

  // an ssh alias such as "work" and the tailnet name of the same machine are one machine
  for (const [key, name] of ownName) {
    if (selfKeys.has(name)) byKey.delete(key);
    const twin = name !== key && !ownName.has(name) ? byKey.get(name) : undefined;
    const f = byKey.get(key);
    if (!twin || !f) continue;
    for (const s of twin.sources) if (!f.sources.includes(s)) f.sources.push(s);
    f.why += `. its own name is ${twin.name}`;
    byKey.delete(name);
  }

  const rank = { ssh: 0, send: 1, none: 2 } as const;
  const machines = [...byKey.values()].sort((a, b) => rank[a.method] - rank[b.method] || Number(b.mine) - Number(a.mine) || a.name.localeCompare(b.name));
  return { self, tailscale: net.state, machines, notes };
}
