// Usage proxy — a transparent localhost passthrough to api.anthropic.com that
// scrapes the `anthropic-ratelimit-unified-*` response headers into a small
// local JSON file so the Command Center can render your Pro/Max session +
// weekly usage (the numbers you'd otherwise open Claude Desktop → Settings →
// Usage to see).
//
// SECURITY / DESIGN CONTRACT — this sits in your API auth path, so:
//   1. It NEVER reads, stores, or logs the request Authorization / x-api-key
//      headers. They are forwarded verbatim and otherwise untouched.
//   2. It only ever inspects RESPONSE headers, and only the rate-limit ones.
//   3. It is a transparent pipe: request and response bodies are streamed, not
//      buffered, and no timeouts are imposed (Claude responses stream for
//      minutes — a timeout would break your sessions).
//   4. It fails OPEN: an upstream error returns 502 to the client but never
//      crashes the proxy, and a write failure is swallowed (the widget going
//      stale must never affect your actual Claude Code traffic).
//   5. It binds to 127.0.0.1 only. Never exposed off-host.
//
// This is opt-in and personal: nothing starts it unless you run
// `claudelink usage --on`. A fresh install never routes any traffic here.

import http from "http";
import https from "https";
import fs from "fs";
import os from "os";
import path from "path";
import { SUPERVISED_ENV } from "./proxy-supervisor.js";

const UPSTREAM_HOST = "api.anthropic.com";

export const NEXUS_DIR = path.join(os.homedir(), ".claudelink");
export const QUOTA_PATH = path.join(NEXUS_DIR, "quota.json");
export const PROXY_LOCK_PATH = path.join(NEXUS_DIR, "quota-proxy.lock");
export const DEFAULT_PROXY_PORT = 8788;

// The only response headers we ever look at.
function isRateLimitHeader(k: string): boolean {
  return /^anthropic-ratelimit-|^retry-after$/i.test(k);
}

function num(v: unknown): number | null {
  const n = Number(Array.isArray(v) ? v[0] : v);
  return Number.isFinite(n) ? n : null;
}

function str(v: unknown): string | null {
  if (v == null) return null;
  return String(Array.isArray(v) ? v[0] : v);
}

interface Window {
  utilization: number | null;
  resetEpoch: number | null;
  status: string | null;
}

// The Fable weekly pool rides on the `unified-7d_oi-*` headers, which are only
// returned on Fable responses (Haiku/Opus/Sonnet calls don't carry them). It
// therefore gets its OWN capturedAtMs so it can be carried forward across
// non-Fable requests and show an accurate "as of" independent of the session/
// weekly meters (which refresh on every call).
interface FableWindow extends Window {
  capturedAtMs: number;
}

export interface QuotaRecord {
  capturedAt: string; // ISO
  capturedAtMs: number;
  overallStatus: string | null; // allowed | allowed_warning | rejected
  binding: string | null; // representative-claim, e.g. "five_hour"
  session: Window | null;
  weekly: Window | null;
  fable: FableWindow | null; // separate Fable weekly pool (unified-7d_oi-*)
  raw: Record<string, string>; // all captured rate-limit headers, for debugging
}

// Build a QuotaRecord from the response headers. Returns null when the response
// carries no unified rate-limit signal (e.g. a non-/v1/messages call) so we
// never clobber a good record with an empty one.
export function buildQuotaRecord(
  headers: http.IncomingHttpHeaders,
  nowMs: number
): QuotaRecord | null {
  const raw: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (isRateLimitHeader(k)) {
      const s = str(v);
      if (s != null) raw[k.toLowerCase()] = s;
    }
  }

  const has5h =
    "anthropic-ratelimit-unified-5h-utilization" in raw ||
    "anthropic-ratelimit-unified-5h-status" in raw;
  const has7d =
    "anthropic-ratelimit-unified-7d-utilization" in raw ||
    "anthropic-ratelimit-unified-7d-status" in raw;
  const hasFable =
    "anthropic-ratelimit-unified-7d_oi-utilization" in raw ||
    "anthropic-ratelimit-unified-7d_oi-status" in raw;
  if (!has5h && !has7d && !hasFable) return null;

  return {
    capturedAt: new Date(nowMs).toISOString(),
    capturedAtMs: nowMs,
    overallStatus: raw["anthropic-ratelimit-unified-status"] ?? null,
    binding: raw["anthropic-ratelimit-unified-representative-claim"] ?? null,
    session: has5h
      ? {
          utilization: num(raw["anthropic-ratelimit-unified-5h-utilization"]),
          resetEpoch: num(raw["anthropic-ratelimit-unified-5h-reset"]),
          status: raw["anthropic-ratelimit-unified-5h-status"] ?? null,
        }
      : null,
    weekly: has7d
      ? {
          utilization: num(raw["anthropic-ratelimit-unified-7d-utilization"]),
          resetEpoch: num(raw["anthropic-ratelimit-unified-7d-reset"]),
          status: raw["anthropic-ratelimit-unified-7d-status"] ?? null,
        }
      : null,
    fable: hasFable
      ? {
          utilization: num(raw["anthropic-ratelimit-unified-7d_oi-utilization"]),
          resetEpoch: num(raw["anthropic-ratelimit-unified-7d_oi-reset"]),
          status: raw["anthropic-ratelimit-unified-7d_oi-status"] ?? null,
          capturedAtMs: nowMs,
        }
      : null,
    raw,
  };
}

// The Fable pool only rides on Fable responses, so a following Haiku/Opus call
// would otherwise blow it away. Carry the last-known Fable reading (with its
// own timestamp intact) forward onto the fresh record when the new response
// didn't include one.
export function mergeFableForward(prev: QuotaRecord | null, next: QuotaRecord): QuotaRecord {
  if (!next.fable && prev?.fable) return { ...next, fable: prev.fable };
  return next;
}

function readQuota(): QuotaRecord | null {
  try {
    return JSON.parse(fs.readFileSync(QUOTA_PATH, "utf-8"));
  } catch {
    return null;
  }
}

function writeQuotaAtomic(rec: QuotaRecord): void {
  try {
    if (!fs.existsSync(NEXUS_DIR)) fs.mkdirSync(NEXUS_DIR, { recursive: true });
    const merged = mergeFableForward(readQuota(), rec);
    const tmp = QUOTA_PATH + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(merged, null, 2) + "\n");
    fs.renameSync(tmp, QUOTA_PATH);
  } catch {
    /* fail-open: a stale widget must never disturb real traffic */
  }
}

export interface ProxyHandle {
  server: http.Server;
  port: number;
  close: () => void;
  stats: () => { requests: number; upstreamErrors: number };
}

export function startUsageProxy(opts?: {
  port?: number;
  onCapture?: (rec: QuotaRecord) => void;
  log?: (msg: string) => void;
}): Promise<ProxyHandle> {
  const port = opts?.port ?? DEFAULT_PROXY_PORT;
  const log = opts?.log ?? (() => {});

  let requests = 0;
  let upstreamErrors = 0;

  // Nothing that happens inside one request may take the proxy down for every
  // other terminal: every stream gets an error listener (an unhandled stream
  // 'error' event throws), and the parts that can throw synchronously are
  // wrapped. Only messages are logged, never headers or error objects.
  const server = http.createServer((req, res) => {
    requests++;
    // Once the response has started, appending an error text would corrupt
    // the stream the client is reading; close the connection instead.
    const fail = () => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      try {
        res.writeHead(502, { "content-type": "text/plain" });
        res.end("claudelink usage-proxy: upstream error");
      } catch {
        res.destroy();
      }
    };
    let upstreamReq: http.ClientRequest | undefined;
    res.on("error", () => upstreamReq?.destroy());
    // A client that cancels mid-stream closes only the response ('aborted'
    // is not emitted once the request body is complete). Without this the
    // upstream socket would stay open, one per cancelled request.
    res.on("close", () => {
      if (!res.writableFinished) upstreamReq?.destroy();
    });
    // Forward request headers verbatim (auth included) — never inspected/logged.
    const fwdHeaders = { ...req.headers, host: UPSTREAM_HOST };
    let up: http.ClientRequest;
    try {
      up = upstreamReq = https.request(
        {
          hostname: UPSTREAM_HOST,
          port: 443,
          path: req.url,
          method: req.method,
          headers: fwdHeaders,
        },
        (upRes) => {
          upRes.on("error", (e) => {
            log(`upstream response error on ${req.url}: ${e.message}`);
            res.destroy();
          });
          try {
            const rec = buildQuotaRecord(upRes.headers, Date.now());
            if (rec) {
              writeQuotaAtomic(rec);
              opts?.onCapture?.(rec);
              const bindLabel = rec.binding ? ` (binding: ${rec.binding})` : "";
              log(`captured quota on ${req.url} → status ${upRes.statusCode}${bindLabel}`);
            }
          } catch {
            /* fail-open: metering must never disturb the request */
          }
          // Transparent passthrough of status + all response headers + body.
          try {
            res.writeHead(upRes.statusCode || 502, upRes.headers);
          } catch (e: any) {
            log(`could not pass the response on for ${req.url}: ${e?.message ?? String(e)}`);
            upRes.resume();
            fail();
            return;
          }
          upRes.pipe(res);
        }
      );
    } catch (e: any) {
      upstreamErrors++;
      log(`could not start the upstream request for ${req.url}: ${e?.message ?? String(e)}`);
      req.resume();
      fail();
      return;
    }

    up.on("error", (e) => {
      upstreamErrors++;
      log(`upstream error on ${req.url}: ${e.message}`);
      fail();
    });

    // Don't leak sockets if the client (Claude Code) hangs up mid-request.
    const abort = () => up.destroy();
    req.on("aborted", abort);
    req.on("error", abort);

    req.pipe(up);
  });

  // A broken client connection must not become an uncaught error.
  server.on("clientError", (_e, socket) => {
    try {
      socket.destroy();
    } catch {}
  });

  // A listen error (e.g. port in use) should reject, not crash the process.
  return new Promise<ProxyHandle>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.removeListener("error", reject);
      log(`listening on 127.0.0.1:${port} → https://${UPSTREAM_HOST}`);
      resolve({
        server,
        port,
        close: () => server.close(),
        stats: () => ({ requests, upstreamErrors }),
      });
    });
  });
}

// The lock names the process that owns the port. Under launchd a dying
// process and its replacement can overlap for a moment, so a process only
// removes the lock while it still names itself; otherwise it would delete its
// successor's lock and `claude-metered` would refuse with the proxy up.
export function removeLockIfOwned(lockPath: string, pid: number): boolean {
  try {
    const raw = JSON.parse(fs.readFileSync(lockPath, "utf-8"));
    if (Number(raw?.pid) !== pid) return false;
    fs.unlinkSync(lockPath);
    return true;
  } catch {
    return false;
  }
}

export function writeLockAtomic(lockPath: string, rec: { pid: number; port: number; startedAt: string }): void {
  const tmp = `${lockPath}.${rec.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(rec, null, 2) + "\n");
  fs.renameSync(tmp, lockPath);
}

export const HEARTBEAT_MS = 60 * 60 * 1000;

// Runnable entry: `node dist/usage-proxy.js [port]`. Started by `claudelink
// usage --on`, under launchd on macOS, as a detached process elsewhere.
// Every way it can end leaves a line in the log: a signal by name, an
// uncaught error with its stack, and the exit code. A SIGKILL cannot be seen
// from inside; launchd records it (see `claudelink usage`).
if (require.main === module) {
  const port = Number(process.argv[2]) || DEFAULT_PROXY_PORT;
  // Override for live tests on a spare port, so they never touch the real lock.
  const lockPath = process.env.CLAUDELINK_PROXY_LOCK || PROXY_LOCK_PATH;
  const startedAtMs = Date.now();
  const stamp = () => new Date().toISOString();
  // fs.writeSync, not process.stderr.write: the line must be on disk before
  // process.exit, and stderr may be a pipe.
  const log = (msg: string) => {
    try {
      fs.writeSync(2, `[${stamp()}] usage-proxy: ${msg}\n`);
    } catch {}
  };
  const uptime = () => {
    const m = Math.round((Date.now() - startedAtMs) / 60000);
    return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`;
  };
  let handle: ProxyHandle | null = null;
  const statsLine = () => {
    const st = handle?.stats();
    const rss = Math.round(process.memoryUsage().rss / 1048576);
    return `uptime ${uptime()}, ${st?.requests ?? 0} requests, ${st?.upstreamErrors ?? 0} upstream errors, rss ${rss} MB`;
  };
  let exiting = false;
  const finish = (why: string, code: number) => {
    if (exiting) return;
    exiting = true;
    log(`stopping: ${why} (${statsLine()})`);
    removeLockIfOwned(lockPath, process.pid);
    process.exit(code);
  };

  process.on("uncaughtException", (e: any) => {
    log(`uncaught error: ${e?.stack ?? e?.message ?? String(e)}`);
    finish("uncaught error", 1);
  });
  process.on("unhandledRejection", (e: any) => {
    log(`unhandled rejection: ${e?.stack ?? e?.message ?? String(e)}`);
    finish("unhandled rejection", 1);
  });
  process.on("exit", (code) => log(`exited with code ${code}`));

  const supervisor = process.env[SUPERVISED_ENV] || "none";
  log(`starting: pid ${process.pid}, parent ${process.ppid}, node ${process.version}, supervisor ${supervisor}`);

  startUsageProxy({ port, log }).then(
    (h) => {
      handle = h;
      try {
        if (!fs.existsSync(NEXUS_DIR)) fs.mkdirSync(NEXUS_DIR, { recursive: true });
        writeLockAtomic(lockPath, { pid: process.pid, port, startedAt: stamp() });
      } catch {
        /* non-fatal */
      }
      for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
        process.on(sig, () => finish(`received ${sig}`, 0));
      }
      const beat = setInterval(() => {
        h.server.getConnections((_e, n) => log(`alive: ${statsLine()}, ${n ?? "?"} open connections`));
      }, HEARTBEAT_MS);
      beat.unref();
    },
    (e: any) => {
      log(`failed to start: ${e?.message ?? String(e)}`);
      exiting = true;
      process.exit(1);
    }
  );
}

// ---- Freshness annotation for the Command Center tile ----
//
// The tile used to render the last captured percentages in large type no
// matter how old they were. The proxy only captures while it is running AND a
// terminal launched through it is making requests, so when either stops, the
// file freezes; a reading weeks old still showed as e.g. "5% / 2%" while the
// real figures were far higher. Two facts make a reading unusable, and both
// are decided here, server-side, where they can be tested:
//   - a window whose reset time has passed has reset since the reading, so its
//     percentage describes a window that no longer exists;
//   - a capture older than STALE_AFTER_MIN is not "current" in any useful sense.
export const STALE_AFTER_MIN = 30;

export interface QuotaFreshness {
  ageMin: number;
  stale: boolean;
  proxyRunning: boolean;
  sessionExpired: boolean;
  weeklyExpired: boolean;
  fableExpired: boolean;
}

function windowExpired(w: { resetEpoch?: number | null } | null | undefined, nowMs: number): boolean {
  if (!w || w.resetEpoch == null) return false;
  return w.resetEpoch * 1000 <= nowMs;
}

export function quotaFreshness(
  rec: { capturedAtMs?: number; session?: any; weekly?: any; fable?: any },
  nowMs: number,
  proxyRunning: boolean
): QuotaFreshness {
  const captured = typeof rec.capturedAtMs === "number" ? rec.capturedAtMs : 0;
  const ageMin = Math.max(0, Math.round((nowMs - captured) / 60000));
  return {
    ageMin,
    stale: ageMin >= STALE_AFTER_MIN,
    proxyRunning,
    sessionExpired: windowExpired(rec.session, nowMs),
    weeklyExpired: windowExpired(rec.weekly, nowMs),
    fableExpired: windowExpired(rec.fable, nowMs),
  };
}

// Is the passthrough proxy alive? Lock present AND its pid answers signal 0.
// Mirrors the CLI's status check; any read/parse failure reads as "not running".
export function proxyIsRunning(lockPath: string = PROXY_LOCK_PATH): boolean {
  try {
    const raw = JSON.parse(fs.readFileSync(lockPath, "utf-8"));
    const pid = Number(raw?.pid);
    if (!Number.isInteger(pid) || pid <= 0) return false;
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
