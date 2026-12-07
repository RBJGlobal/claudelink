import http from "http";
import path from "path";
import os from "os";
import fs from "fs";
import { spawn, execFileSync } from "child_process";

const NEXUS_DIR = path.join(os.homedir(), ".claudelink");
const LOCK_PATH = path.join(NEXUS_DIR, "ui.lock");
export const UI_LOG_PATH = path.join(NEXUS_DIR, "ui.log");
const UI_LOG_MAX_BYTES = 5 * 1024 * 1024;

// The detached Command Center writes its stdout and stderr here, so a crash or
// an uncaught error leaves a trace (it used to go to /dev/null). Above 5 MB the
// old file moves to ui.log.1 (one generation kept). Null on any failure: the
// UI then starts with its output discarded, as before.
export function openUILog(logPath: string = UI_LOG_PATH): number | null {
  try {
    try {
      if (fs.statSync(logPath).size > UI_LOG_MAX_BYTES) {
        fs.renameSync(logPath, logPath + ".1");
      }
    } catch {
      /* no log yet */
    }
    return fs.openSync(logPath, "a", 0o600);
  } catch {
    return null;
  }
}
const DEFAULT_PORT = 7878;

interface LockInfo {
  pid: number;
  port: number;
  startedAt: string;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readLock(): LockInfo | null {
  try {
    return JSON.parse(fs.readFileSync(LOCK_PATH, "utf8"));
  } catch {
    return null;
  }
}

async function pingHeartbeat(port: number, timeoutMs = 800): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.get(
      { hostname: "127.0.0.1", port, path: "/api/heartbeat", timeout: timeoutMs },
      (res) => {
        const ok = res.statusCode === 200;
        res.resume();
        resolve(ok);
      }
    );
    req.on("error", () => resolve(false));
    req.on("timeout", () => { req.destroy(); resolve(false); });
  });
}

function openInBrowser(url: string): void {
  try {
    if (process.platform === "darwin") {
      spawn("open", [url], { stdio: "ignore", detached: true }).unref();
    } else if (process.platform === "win32") {
      spawn("cmd", ["/c", "start", "", url], { stdio: "ignore", detached: true }).unref();
    } else {
      spawn("xdg-open", [url], { stdio: "ignore", detached: true }).unref();
    }
  } catch {
    // browser failure is non-fatal — UI still reachable at the URL
  }
}

/**
 * Spawn the UI server as a detached process if one isn't already running,
 * and open the browser. Safe to call repeatedly.
 *
 * Returns the URL of the running UI, or null if it couldn't be started.
 */
export async function launchUIIfNeeded(opts: { openBrowser?: boolean } = {}): Promise<string | null> {
  if (process.env.CLAUDELINK_UI === "off") return null;

  if (!fs.existsSync(NEXUS_DIR)) {
    try { fs.mkdirSync(NEXUS_DIR, { recursive: true }); } catch {}
  }

  const existing = readLock();
  if (existing && isProcessAlive(existing.pid)) {
    const alive = await pingHeartbeat(existing.port);
    if (alive) {
      return `http://127.0.0.1:${existing.port}`;
    }
  }
  // Lock is stale or the previous UI died. Remove it so we can start fresh.
  try { fs.unlinkSync(LOCK_PATH); } catch {}

  const uiBin = path.join(__dirname, "ui-bin.js");
  if (!fs.existsSync(uiBin)) return null;

  const out = openUILog();
  const child = spawn(process.execPath, [uiBin, String(DEFAULT_PORT)], {
    detached: true,
    stdio: out === null ? "ignore" : ["ignore", out, out],
    env: { ...process.env },
  });
  child.unref();
  if (out !== null) {
    try { fs.closeSync(out); } catch {}
  }

  // Wait briefly for the child to bind + write the lock.
  for (let i = 0; i < 25; i++) {
    await new Promise((r) => setTimeout(r, 80));
    const lock = readLock();
    if (lock && isProcessAlive(lock.pid)) {
      const ok = await pingHeartbeat(lock.port);
      if (ok) {
        const url = `http://127.0.0.1:${lock.port}`;
        if (opts.openBrowser !== false) openInBrowser(url);
        return url;
      }
    }
  }
  return null;
}

// SIGTERM, then SIGKILL if the process is still alive after graceMs. On
// 2026-12-06 a stuck Command Center ignored SIGTERM and kept port 7878, so a
// plain SIGTERM left `claudelink ui` unable to start a fresh one.
// true: the Command Center. false: some other process. null: could not tell
// (ps failed or timed out).
function isUIProcess(pid: number): boolean | null {
  try {
    const cmd = execFileSync("ps", ["-p", String(pid), "-o", "command="], {
      encoding: "utf8",
      timeout: 5000,
    });
    return cmd.includes("ui-bin.js") || cmd.includes("claudelink-ui");
  } catch {
    return null;
  }
}

export async function stopUI(graceMs = 3000): Promise<boolean> {
  const lock = readLock();
  if (!lock) return false;
  if (!isProcessAlive(lock.pid)) {
    try { fs.unlinkSync(LOCK_PATH); } catch {}
    return false;
  }
  // Signal only a process that is really the Command Center: a lock left by
  // a UI that died can name a pid macOS has since given to something else.
  const isUI = isUIProcess(lock.pid);
  if (isUI === null) return false; // unknown: leave the lock and the process alone
  if (!isUI) {
    try { fs.unlinkSync(LOCK_PATH); } catch {}
    return false;
  }
  try {
    process.kill(lock.pid, "SIGTERM");
  } catch {
    return false;
  }
  for (let waited = 0; waited < graceMs; waited += 100) {
    await new Promise((r) => setTimeout(r, 100));
    if (!isProcessAlive(lock.pid)) return true;
  }
  try {
    process.kill(lock.pid, "SIGKILL");
  } catch {
    /* already gone */
  }
  try {
    const now = readLock();
    if (now && now.pid === lock.pid) fs.unlinkSync(LOCK_PATH);
  } catch {}
  return true;
}

export function getUIStatus(): { running: boolean; pid?: number; port?: number; url?: string } {
  const lock = readLock();
  if (!lock) return { running: false };
  if (!isProcessAlive(lock.pid)) return { running: false };
  return {
    running: true,
    pid: lock.pid,
    port: lock.port,
    url: `http://127.0.0.1:${lock.port}`,
  };
}
