// Keeps the usage proxy alive on macOS with a per-user launchd agent.
//
// Every metered Claude Code terminal talks to the proxy on 127.0.0.1:8788. A
// detached process has no supervisor: when it stops, every metered terminal
// gets "Connection refused" until someone runs `claudelink usage --on` again.
// A launchd agent with KeepAlive restarts it within seconds (Claude Code
// retries failed requests for minutes, so a restart is usually not even seen),
// and RunAtLoad brings it back at login after a reboot.
//
// Installed only by `claudelink usage --on`, removed by `claudelink usage
// --off`. Nothing here runs on a fresh install. Other platforms keep the
// detached process.
//
// Everything that touches the system goes through a `Launchctl` runner and an
// explicit agent directory, so tests never call launchctl or write to
// ~/Library/LaunchAgents.

import fs from "fs";
import os from "os";
import path from "path";
import { spawnSync } from "child_process";

export const PROXY_AGENT_LABEL = "ai.claudelink.usage-proxy";
export const SUPERVISED_ENV = "CLAUDELINK_PROXY_SUPERVISED";

export interface AgentSpec {
  label: string;
  nodePath: string;
  proxyPath: string;
  port: number;
  logPath: string;
}

function xmlEscape(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

// KeepAlive is unconditional on purpose: the proxy exits 0 on SIGTERM, and a
// SIGTERM from outside is one of the ways it has stopped. `SuccessfulExit:
// false` would leave it down after exactly that.
export function buildAgentPlist(spec: AgentSpec): string {
  const s = (v: string) => `<string>${xmlEscape(v)}</string>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  ${s(spec.label)}
  <key>ProgramArguments</key>
  <array>
    ${s(spec.nodePath)}
    ${s(spec.proxyPath)}
    ${s(String(spec.port))}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>${SUPERVISED_ENV}</key>
    ${s("launchd")}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>ProcessType</key>
  ${s("Interactive")}
  <key>StandardOutPath</key>
  ${s(spec.logPath)}
  <key>StandardErrorPath</key>
  ${s(spec.logPath)}
</dict>
</plist>
`;
}

// Reads back the program paths of an installed agent (for the status check).
export function parseAgentProgram(plist: string): { nodePath: string; proxyPath: string; port: number } | null {
  const m = plist.match(/<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/);
  if (!m) return null;
  const vals = [...m[1].matchAll(/<string>([\s\S]*?)<\/string>/g)].map((x) =>
    x[1]
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&amp;/g, "&")
  );
  if (vals.length < 3) return null;
  return { nodePath: vals[0], proxyPath: vals[1], port: Number(vals[2]) };
}

export interface LaunchctlResult {
  status: number;
  stdout: string;
  stderr: string;
}
export type Launchctl = (args: string[]) => LaunchctlResult;

export const realLaunchctl: Launchctl = (args) => {
  const r = spawnSync("/bin/launchctl", args, { encoding: "utf-8", timeout: 15000 });
  return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
};

export interface SupervisorEnv {
  label: string;
  agentDir: string; // ~/Library/LaunchAgents
  uid: number;
  launchctl: Launchctl;
  sleep?: (ms: number) => void;
}

function syncSleep(ms: number) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function defaultSupervisorEnv(): SupervisorEnv {
  return {
    label: PROXY_AGENT_LABEL,
    agentDir: path.join(os.homedir(), "Library", "LaunchAgents"),
    uid: process.getuid ? process.getuid() : 501,
    launchctl: realLaunchctl,
  };
}

export function supervisionSupported(platform: NodeJS.Platform = process.platform): boolean {
  return platform === "darwin";
}

export function agentPlistPath(env: SupervisorEnv): string {
  return path.join(env.agentDir, `${env.label}.plist`);
}

function target(env: SupervisorEnv): string {
  return `gui/${env.uid}/${env.label}`;
}

export interface AgentState {
  loaded: boolean;
  pid: number | null;
  lastExit: string | null; // as launchd reports it, e.g. "(signal) Killed: 9" or "0"
  runs: number | null;
}

// Parses `launchctl print gui/<uid>/<label>` output.
export function parseAgentState(out: string): Omit<AgentState, "loaded"> {
  const pid = out.match(/^\s*pid = (\d+)/m);
  // A process killed by a signal shows "last terminating signal = Killed: 9";
  // otherwise "last exit code = 0" or "(never exited)".
  const signal = out.match(/^\s*last terminating signal = (.+)$/m);
  const lastExit = out.match(/^\s*last exit (?:code|reason) = (.+)$/m);
  const runs = out.match(/^\s*runs = (\d+)/m);
  return {
    pid: pid ? Number(pid[1]) : null,
    lastExit: signal ? `signal ${signal[1].trim()}` : lastExit ? lastExit[1].trim() : null,
    runs: runs ? Number(runs[1]) : null,
  };
}

export function agentState(env: SupervisorEnv): AgentState {
  const r = env.launchctl(["print", target(env)]);
  if (r.status !== 0) return { loaded: false, pid: null, lastExit: null, runs: null };
  return { loaded: true, ...parseAgentState(r.stdout) };
}

// Writes the plist (always, so a moved node or package path is picked up) and
// loads it. Safe to call when it is already loaded: it is unloaded first.
export function installAgent(env: SupervisorEnv, spec: Omit<AgentSpec, "label">): { ok: boolean; error?: string } {
  try {
    fs.mkdirSync(env.agentDir, { recursive: true });
    const plistPath = agentPlistPath(env);
    const tmp = plistPath + ".tmp";
    fs.writeFileSync(tmp, buildAgentPlist({ ...spec, label: env.label }));
    fs.renameSync(tmp, plistPath);
    if (agentState(env).loaded) env.launchctl(["bootout", target(env)]);
    env.launchctl(["enable", target(env)]);
    // Right after a bootout, bootstrap can fail with "5: Input/output error"
    // while launchd is still tearing the old job down. Retry a few times.
    let r: LaunchctlResult = { status: 1, stdout: "", stderr: "" };
    for (let attempt = 0; attempt < 4; attempt++) {
      if (attempt > 0) (env.sleep ?? syncSleep)(750);
      r = env.launchctl(["bootstrap", `gui/${env.uid}`, plistPath]);
      if (r.status === 0 || agentState(env).loaded) return { ok: true };
    }
    return { ok: false, error: (r.stderr || r.stdout).trim() || `launchctl bootstrap exited ${r.status}` };
  } catch (e: any) {
    return { ok: false, error: e?.message ?? String(e) };
  }
}

// Unloads first (so launchd cannot restart it), then removes the plist so it
// does not come back at the next login.
// stillLoaded = true means launchd still holds the job: the caller must not
// report the proxy as stopped (launchd would restart it).
export function removeAgent(env: SupervisorEnv): { wasInstalled: boolean; stillLoaded: boolean; error?: string } {
  const plistPath = agentPlistPath(env);
  const wasLoaded = agentState(env).loaded;
  if (wasLoaded) {
    const r = env.launchctl(["bootout", target(env)]);
    if (agentState(env).loaded) {
      return { wasInstalled: true, stillLoaded: true, error: (r.stderr || r.stdout).trim() || `launchctl bootout exited ${r.status}` };
    }
  }
  let hadFile = false;
  try {
    fs.unlinkSync(plistPath);
    hadFile = true;
  } catch {
    /* not installed */
  }
  return { wasInstalled: wasLoaded || hadFile, stillLoaded: false };
}

export function agentInstalled(env: SupervisorEnv): boolean {
  return fs.existsSync(agentPlistPath(env));
}

// Status warning: launchd retries a missing program forever without telling
// anyone, so say so when the node or proxy path in the plist is gone (an nvm
// version removed, the package moved).
export function agentPathProblem(env: SupervisorEnv): string | null {
  let plist: string;
  try {
    plist = fs.readFileSync(agentPlistPath(env), "utf-8");
  } catch {
    return null;
  }
  const prog = parseAgentProgram(plist);
  if (!prog) return "the launch agent file could not be read";
  if (!fs.existsSync(prog.nodePath)) return `node is no longer at ${prog.nodePath}`;
  if (!fs.existsSync(prog.proxyPath)) return `the proxy is no longer at ${prog.proxyPath}`;
  return null;
}

// launchd runs the node binary named in the plist. A version-specific path
// (a Homebrew Cellar folder) disappears on upgrade and the proxy would stop
// for good, so prefer a stable link that points at the same binary.
export function stableNodePath(
  execPath: string,
  candidates: string[] = ["/opt/homebrew/bin/node", "/usr/local/bin/node"]
): string {
  let real: string;
  try {
    real = fs.realpathSync(execPath);
  } catch {
    return execPath;
  }
  for (const c of candidates) {
    try {
      if (c !== execPath && fs.realpathSync(c) === real) return c;
    } catch {}
  }
  return execPath;
}

// The last "failed to start" line of the proxy log, for status when launchd
// keeps restarting a proxy that cannot start (port held by something else).
export function lastStartFailure(logPath: string, maxBytes = 65536): string | null {
  try {
    const st = fs.statSync(logPath);
    const len = Math.min(st.size, maxBytes);
    const fd = fs.openSync(logPath, "r");
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, st.size - len);
    fs.closeSync(fd);
    const lines = buf.toString("utf-8").split("\n");
    let lastStart = -1;
    let lastFail = -1;
    lines.forEach((l, i) => {
      if (/usage-proxy: listening on /.test(l)) lastStart = i;
      if (/usage-proxy: failed to start: /.test(l)) lastFail = i;
    });
    return lastFail > lastStart ? lines[lastFail].trim() : null;
  } catch {
    return null;
  }
}
