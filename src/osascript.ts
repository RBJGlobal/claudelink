// One way to run osascript from the Command Center's background jobs.
//
// Why: every osascript launch opens a connection to the macOS window server,
// and an osascript killed while it waits on an Apple event leaves about one
// window-server port behind for good (measured: 100 killed calls, +98 ports
// that never came back). execFileSync / execFile with `timeout` kill the child
// at the time limit, so every slow iTerm2 answer used to cost a port. The
// window server is killed by the kernel when it holds too many ports, which
// ends the user's login session.
//
// Rules this module enforces:
//   - No call is killed at its normal time limit. At softLimitMs the caller
//     stops waiting ("abandoned") and the child is left to finish on its own.
//   - A call still running after HARD_LIMIT_MS is killed: a wedged iTerm2
//     then costs at most one port per job instead of one per tick.
//   - At most MAX_IN_FLIGHT osascripts at once, and at most one per key (a
//     job name or a tty), counting abandoned ones that are still running. A
//     call that would exceed either limit is not started ("busy").
//   - Counts per label are logged once an hour to ~/.claudelink/osascript.log,
//     with one line for every abandoned or hard-killed call.

import fs from "fs";
import os from "os";
import path from "path";
import { spawn, ChildProcess } from "child_process";

export type OsaOutcome =
  | { kind: "ok"; stdout: string }
  | { kind: "error"; code: number | null; stderr: string }
  | { kind: "abandoned" }
  | { kind: "busy" };

export interface OsaOptions {
  /** Short job name for the log, e.g. "rw-read", "keystroke", "notify". */
  label: string;
  /** Stop waiting after this long; the child keeps running. */
  softLimitMs: number;
  /** At most one call per key runs at a time (default: the label). */
  key?: string;
}

export const MAX_IN_FLIGHT = 3;
export const HARD_LIMIT_MS = 120_000;
const SUMMARY_EVERY_MS = 60 * 60 * 1000;
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

type SpawnFn = (args: string[]) => ChildProcess;
const realSpawn: SpawnFn = (args) =>
  spawn("osascript", args, { stdio: ["ignore", "pipe", "pipe"] });
let spawnFn: SpawnFn = realSpawn;
let logPath = path.join(os.homedir(), ".claudelink", "osascript.log");
let hardLimitMs = HARD_LIMIT_MS;

/** Test seam: replace the process spawner (null restores the real one). */
export function __setOsaSpawnForTests(fn: SpawnFn | null): void {
  spawnFn = fn ?? realSpawn;
}
/** Test seam: log file and hard limit. */
export function __setOsaTestConfig(cfg: { logPath?: string; hardLimitMs?: number }): void {
  if (cfg.logPath) logPath = cfg.logPath;
  if (cfg.hardLimitMs !== undefined) hardLimitMs = cfg.hardLimitMs;
}

export interface OsaCounts {
  launched: number;
  ok: number;
  error: number;
  abandoned: number;
  hardKilled: number;
  busy: number;
}

let inFlight = 0;
const inFlightKeys = new Set<string>();
let counts = new Map<string, OsaCounts>();
let windowStart = Date.now();

function count(label: string): OsaCounts {
  let c = counts.get(label);
  if (!c) {
    c = { launched: 0, ok: 0, error: 0, abandoned: 0, hardKilled: 0, busy: 0 };
    counts.set(label, c);
  }
  return c;
}

function logLine(line: string): void {
  try {
    fs.appendFileSync(logPath, `${new Date().toISOString()} ${line}\n`);
  } catch {
    // logging never breaks a caller
  }
}

function maybeLogSummary(now: number): void {
  if (now - windowStart < SUMMARY_EVERY_MS) return;
  const mins = Math.round((now - windowStart) / 60000);
  const parts = [...counts.entries()].map(
    ([l, c]) =>
      `${l}: launched=${c.launched} ok=${c.ok} error=${c.error} abandoned=${c.abandoned} ` +
      `hardKilled=${c.hardKilled} busy=${c.busy}`
  );
  logLine(`summary ${mins}min ${parts.length ? parts.join("; ") : "no calls"}`);
  counts = new Map();
  windowStart = now;
}

/** Counts since the last hourly summary, and calls running now. */
export function getOsaStats(): { inFlight: number; keys: string[]; counts: Record<string, OsaCounts> } {
  return { inFlight, keys: [...inFlightKeys], counts: Object.fromEntries(counts) };
}

/** True while a call holding `key` is still running (abandoned ones included). */
export function osaKeyBusy(key: string): boolean {
  return inFlightKeys.has(key);
}

/** True when runOsascript with this key would start now rather than return
 *  "busy". Nothing can change this between the check and a runOsascript call
 *  made in the same synchronous step. */
export function osaCanStart(key: string): boolean {
  return inFlight < MAX_IN_FLIGHT && !inFlightKeys.has(key);
}

export function runOsascript(script: string, opts: OsaOptions): Promise<OsaOutcome> {
  const key = opts.key ?? opts.label;
  const c = count(opts.label);
  maybeLogSummary(Date.now());
  if (inFlight >= MAX_IN_FLIGHT || inFlightKeys.has(key)) {
    c.busy++;
    return Promise.resolve({ kind: "busy" });
  }

  let child: ChildProcess;
  try {
    child = spawnFn(["-e", script]);
  } catch (e: any) {
    c.error++;
    return Promise.resolve({ kind: "error", code: null, stderr: String(e?.message ?? e) });
  }
  c.launched++;
  inFlight++;
  inFlightKeys.add(key);
  const t0 = Date.now();

  return new Promise<OsaOutcome>((resolve) => {
    let settled = false;
    let exited = false;
    let stdout = "";
    let stderr = "";
    const settle = (o: OsaOutcome) => {
      if (settled) return;
      settled = true;
      resolve(o);
    };

    // Decode as a stream so a multi-byte character split across two chunks
    // is not garbled.
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (d: Buffer | string) => {
      if (stdout.length < MAX_OUTPUT_BYTES) stdout += String(d);
    });
    child.stderr?.on("data", (d: Buffer | string) => {
      if (stderr.length < 64 * 1024) stderr += String(d);
    });

    const soft = setTimeout(() => {
      if (exited) return;
      c.abandoned++;
      logLine(`abandoned label=${opts.label} key=${key} after ${opts.softLimitMs}ms (left running)`);
      settle({ kind: "abandoned" });
    }, opts.softLimitMs);
    soft.unref();

    const hard = setTimeout(() => {
      if (exited) return;
      c.hardKilled++;
      logLine(`hard-kill label=${opts.label} key=${key} after ${hardLimitMs}ms`);
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
    }, hardLimitMs);
    hard.unref();

    const finish = (code: number | null, spawnError?: Error) => {
      if (exited) return;
      exited = true;
      clearTimeout(soft);
      clearTimeout(hard);
      inFlight--;
      inFlightKeys.delete(key);
      if (settled) {
        logLine(`finished-late label=${opts.label} key=${key} code=${code} after ${Date.now() - t0}ms`);
        return;
      }
      if (spawnError) {
        c.error++;
        settle({ kind: "error", code: null, stderr: String(spawnError.message) });
      } else if (code === 0) {
        c.ok++;
        settle({ kind: "ok", stdout });
      } else {
        c.error++;
        settle({ kind: "error", code, stderr: stderr.trim().slice(0, 500) });
      }
    };
    // 'error' after a successful spawn (e.g. a failed kill) is not an exit:
    // the child is still running and 'close' will follow.
    child.on("error", (e) => {
      if (child.pid === undefined) finish(null, e);
    });
    child.on("close", (code) => finish(code));
  });
}

/** Fire-and-forget: a desktop notification that never blocks its caller. */
export function notifyAsync(message: string, title: string, subtitle?: string): void {
  if (process.platform !== "darwin") return;
  const q = (s: string) =>
    '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/[\r\n\t]+/g, " ").trim() + '"';
  const script =
    `display notification ${q(message)} with title ${q(title)}` + (subtitle ? ` subtitle ${q(subtitle)}` : "");
  // One key for all notifications: a slow Notification Center can hold at
  // most one slot, never all of them. A notification that finds the slot
  // busy is dropped.
  void runOsascript(script, { label: "notify", softLimitMs: 5000, key: "notify" });
}
