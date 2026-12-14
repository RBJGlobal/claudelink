// Auto-nudge scheduler — periodically types "check for updates" into each
// registered agent's terminal whose inbox has unread messages addressed to
// it. Bypasses the prompt-injection trip that direct Stop-hook content
// embedding hits: instead of injecting external content, we simulate the
// keystroke the user would type by hand, and let the existing
// UserPromptSubmit hook (which Claude trusts via additionalContext) inject
// the inbox-check directive.
//
// Per-terminal app dispatch:
//   tmux     — `tmux send-keys -t <pane_id> "<text>" Enter` (no permissions)
//   iterm2   — osascript using iTerm2's AppleScript dictionary, matched by tty
//   terminal — System Events keystroke (needs Accessibility perm; logged but
//              not currently invoked to avoid silent-perms-prompt). Treated
//              as unsupported in v1.
//   other    — skipped silently. terminal_app value is logged.

import path from "path";
import os from "os";
import fs from "fs";
import { execFileSync } from "child_process";
import Database from "better-sqlite3";
import {
  readSchedulerSettings,
  SchedulerSettings,
} from "./scheduler-settings.js";
import { isAgentAlive } from "./liveness.js";
import { runOsascript, osaKeyBusy } from "./osascript.js";

const NEXUS_DIR = path.join(os.homedir(), ".claudelink");
const DB_PATH = path.join(NEXUS_DIR, "nexus.db");
const LOG_PATH = path.join(NEXUS_DIR, "scheduler.log");

const NUDGE_TEXT = "check for updates";

export interface NudgeCandidate {
  id: string;
  role: string;
  tty: string;
  terminal_app: string | null;
  pane_id: string | null;
  pid: number;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function logLine(line: string): void {
  try {
    fs.appendFileSync(LOG_PATH, `${new Date().toISOString()} ${line}\n`);
  } catch {
    // logging never breaks the scheduler
  }
}

function escapeForAppleScript(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

// Result meanings: "ok" delivered; "skip" can never be delivered (unsupported
// terminal); "fail" definitely not delivered; "unknown" the dispatcher timed
// out AFTER handing the keystroke to the terminal, so it may well have landed.
// iTerm2 queues `write text` behind TUI rendering, so osascript can be killed at
// the timeout while the text still arrives. Callers that type an irreversible
// command (/compact, /clear) must NOT retry on "unknown": that is what typed
// /compact seven times into one terminal.
export function injectKeystroke(c: NudgeCandidate, text: string): "ok" | "skip" | "fail" | "unknown" {
  const app = (c.terminal_app || "").toLowerCase();
  try {
    if (app === "tmux") {
      if (!c.pane_id) {
        logLine(
          `skip role=${c.role} tty=${c.tty} reason="tmux but no pane_id"`
        );
        return "skip";
      }
      execFileSync("tmux", ["send-keys", "-t", c.pane_id, text, "Enter"], {
        timeout: 2000,
        stdio: ["ignore", "ignore", "pipe"],
      });
      return "ok";
    }

    if (app === "iterm2") {
      // An async keystroke for this terminal may still be running (left to
      // finish after its soft limit). Typing now could interleave the two.
      if (osaKeyBusy(`tty:${c.tty}`)) {
        logLine(`fail role=${c.role} tty=${c.tty} reason="busy: an osascript for this terminal is still running"`);
        return "fail";
      }
      // Two-write dispatch — required for Codex CLI compatibility.
      //
      // iTerm2's `write text` with multi-character content goes through a
      // bracketed-paste path: the bytes arrive at the receiving process as a
      // PASTE, not as keystrokes. CLIs whose TUI reads keyboard events (Codex)
      // see the embedded CR/LF as "characters within pasted content," not as
      // an Enter key press, and the prompt sits in the input field unsubmitted.
      //
      // Empirically: a SECOND `write text` call containing only the CR byte
      // (no other characters, no newline) is treated as a single keystroke and
      // delivered as the Enter key. So we split: text first (without newline),
      // then a tiny delay, then a standalone CR write (also without newline).
      // The delay keeps the two events ordered as separate dispatches.
      //
      // This is correct for Claude Code and Gemini CLI too — both accept CR
      // as the submit byte.
      const script = itermKeystrokeScript(c.tty, text);
      execFileSync("osascript", ["-e", script], {
        timeout: 3000,
        stdio: ["ignore", "ignore", "pipe"],
      });
      return "ok";
    }

    // Apple Terminal and unknowns: skip with a log entry. Could be
    // wired up via System Events keystroke but that needs Accessibility
    // permission which we don't want to silently prompt for.
    logLine(
      `skip role=${c.role} tty=${c.tty} terminal_app="${c.terminal_app ?? "null"}" reason="unsupported terminal_app"`
    );
    return "skip";
  } catch (err: any) {
    logLine(
      `fail role=${c.role} tty=${c.tty} terminal_app="${c.terminal_app}" error="${err?.message ?? String(err)}"`
    );
    const code = err?.code ?? "";
    const msg = String(err?.message ?? "");
    if (app === "iterm2" && (code === "ETIMEDOUT" || /ETIMEDOUT/.test(msg))) {
      return "unknown";
    }
    return "fail";
  }
}

// Control characters are built outside the tell block. Inside it the word
// "character" is resolved against iTerm2's dictionary, and the Command Center
// log showed that compile failing at times ("Expected , but found class
// name"); outside the block it is plain AppleScript.
//
// The Enter goes in a second write, half a second after the text. Codex CLI
// treats an Enter that follows typed text within a short window as part of
// a paste and inserts a line break instead of submitting; with 50 ms the
// text stayed unsubmitted in a Codex 0.177 prompt.
export const KEYSTROKE_ENTER_DELAY_S = 0.5;
export function itermKeystrokeScript(tty: string, text: string): string {
  return `set cr to (character id 13)
      tell application "iTerm2"
        repeat with w in windows
          repeat with t in tabs of w
            repeat with s in sessions of t
              if (tty of s) is "${escapeForAppleScript(tty)}" then
                tell s to write text "${escapeForAppleScript(text)}" without newline
                delay ${KEYSTROKE_ENTER_DELAY_S}
                tell s to write text cr without newline
              end if
            end repeat
          end repeat
        end repeat
      end tell`;
}

// Some agents register with terminal_app NULL even though they run in
// iTerm2: Codex runs its MCP servers inside a shared background daemon, and
// the registration-time iTerm2 lookup does not succeed from there. The
// Command Center asks iTerm2 itself, by tty, before giving up on such an
// agent. Prints "iterm2" when a session owns the tty, nothing otherwise.
// The "is running" check keeps the lookup from launching iTerm2 when it is
// closed (for an agent that runs in some other terminal).
export function itermOwnsTtyScript(tty: string): string {
  return `set found to ""
      if application "iTerm2" is running then
        tell application "iTerm2"
          repeat with w in windows
            repeat with t in tabs of w
              repeat with s in sessions of t
                if (tty of s) is "${escapeForAppleScript(tty)}" then set found to "iterm2"
              end repeat
            end repeat
          end repeat
        end tell
      end if
      return found`;
}

// A negative or failed lookup is retried after this long, so a terminal
// that moves into iTerm2 (or an iTerm2 that was not running) is picked up.
export const TTY_LOOKUP_RETRY_MS = 10 * 60_000;

export interface TtyLookupEntry {
  app: "iterm2" | null;
  checkedAt: number;
}

// Returned while a lookup could not run or finish this tick (too many
// osascripts in flight, or the lookup is still running). Nothing is cached
// and nothing is typed; the next tick tries again.
export const LOOKUP_PENDING = "lookup-pending";

// Returns the terminal app to dispatch with. A stored terminal_app always
// wins. For NULL, the answer is cached per agent and tty (a re-registered
// agent or a reused tty gets a fresh lookup): a positive answer is reused,
// a negative or failed one until TTY_LOOKUP_RETRY_MS has passed.
export async function resolveTerminalApp(
  c: NudgeCandidate,
  cache: Map<string, TtyLookupEntry>,
  now = Date.now(),
  softLimitMs = 10_000
): Promise<string | null> {
  if (c.terminal_app) return c.terminal_app;
  if (!c.tty) return null;
  const cacheKey = `${c.id}|${c.tty}`;
  const hit = cache.get(cacheKey);
  if (hit && (hit.app === "iterm2" || now - hit.checkedAt < TTY_LOOKUP_RETRY_MS)) {
    return hit.app;
  }
  const r = await runOsascript(itermOwnsTtyScript(c.tty), {
    label: "tty-lookup",
    softLimitMs,
    key: `tty:${c.tty}`,
  });
  if (r.kind === "busy" || r.kind === "abandoned") {
    // Not cached: try again next tick.
    return LOOKUP_PENDING;
  }
  const app = r.kind === "ok" && r.stdout.trim() === "iterm2" ? "iterm2" : null;
  cache.set(cacheKey, { app, checkedAt: now });
  logLine(
    `tty-lookup role=${c.role} tty=${c.tty} result=${app ?? "none"}${r.kind === "error" ? ` error="osascript exit ${r.code}: ${r.stderr.trim()}"` : ""}`
  );
  return app;
}

// How long the background jobs wait for a keystroke before reporting
// "unknown". The osascript is NOT killed at this point (that leaks a
// window-server port each time); it is left to finish, and no other
// keystroke for the same terminal starts until it has.
export const KEYSTROKE_SOFT_LIMIT_MS = 10_000;

// Async form of injectKeystroke for the Command Center's background jobs
// (scheduler, context watcher, Recovery Watcher). Same result contract:
//   "ok"      delivered
//   "skip"    can never be delivered (unsupported terminal)
//   "fail"    nothing was typed (osascript error, or another osascript for
//             this terminal is still running, or too many are running)
//   "unknown" still running after the soft limit: it may well land. Callers
//             that type an irreversible command must not retry on "unknown".
// The one-per-terminal rule also keeps two jobs from typing into the same
// terminal at once, which the synchronous version got from blocking the
// event loop.
export async function injectKeystrokeAsync(
  c: NudgeCandidate,
  text: string,
  softLimitMs = KEYSTROKE_SOFT_LIMIT_MS
): Promise<"ok" | "skip" | "fail" | "unknown"> {
  const app = (c.terminal_app || "").toLowerCase();
  if (app !== "iterm2") return injectKeystroke(c, text);
  const r = await runOsascript(itermKeystrokeScript(c.tty, text), {
    label: "keystroke",
    softLimitMs,
    key: `tty:${c.tty}`,
  });
  switch (r.kind) {
    case "ok":
      return "ok";
    case "abandoned":
      logLine(`unknown role=${c.role} tty=${c.tty} reason="osascript still running after ${softLimitMs}ms (left to finish)"`);
      return "unknown";
    case "busy":
      logLine(`fail role=${c.role} tty=${c.tty} reason="busy: an osascript for this terminal (or too many in total) is still running"`);
      return "fail";
    default:
      logLine(`fail role=${c.role} tty=${c.tty} terminal_app="iterm2" error="osascript exit ${r.code}: ${r.stderr}"`);
      return "fail";
  }
}

// Every unread message from another agent wakes the recipient, FYIs
// included: an agent that waits for the operator's next prompt can sit on a
// task indefinitely when the sender mislabels it as an FYI. Messages an
// agent sent to itself never wake it.

// Exported for testability.
export function selectCandidates(db: Database.Database): NudgeCandidate[] {
  // Live agents with a known TTY, autonomous_reply on, and at least one
  // unread message addressed to them (or unaddressed broadcast). The EXISTS
  // subquery means no nudge fires for an empty inbox.
  const rows = db
    .prepare(
      `SELECT a.id, a.role, a.tty, a.terminal_app, a.pane_id, a.pid, a.last_seen
       FROM agents a
       WHERE a.tty IS NOT NULL
         AND a.autonomous_reply = 1
         AND EXISTS (
           SELECT 1 FROM messages m
           WHERE m.read = 0
             AND m.from_agent != a.id
             AND (m.to_agent = a.id OR m.to_agent IS NULL)
         )`
    )
    .all() as NudgeCandidate[];
  return rows.filter((c) => isAgentAlive(c));
}

// Per-agent recheck — guards against shared-broadcast races where an
// earlier candidate in this tick (or a separate readInbox path like a
// Stop hook firing concurrently) already consumed the only unread row.
// SQL mirrors the EXISTS clause in selectCandidates exactly so the
// "is this agent still eligible?" semantics match the original filter.
// Returns true if the agent has unread mail right NOW.
export function hasUnreadMail(db: Database.Database, agentId: string): boolean {
  const row = db
    .prepare(
      `SELECT 1 FROM messages m
       WHERE m.read = 0
         AND m.from_agent != ?
         AND (m.to_agent = ? OR m.to_agent IS NULL)
       LIMIT 1`
    )
    .get(agentId, agentId);
  return row !== undefined;
}

// --- Unanswered-nudge backoff -------------------------------------------
//
// A nudge that lands but is never submitted (iTerm2 delivering queued
// keystrokes in a burst that the CLI reads as a paste) leaves the inbox
// unread, so the next tick nudges again, forever: 531 attempts into one
// terminal overnight. After MAX_UNANSWERED_NUDGES attempts for the same
// unread mail, stop. Start again only when something changes: a newer
// message arrives, or the terminal shows activity (its Stop hook fired)
// after the last attempt.

export const MAX_UNANSWERED_NUDGES = 3;

export interface NudgeState {
  newestUnreadId: number; // newest unread message id the attempts were for
  attempts: number; // attempts that may have typed into the terminal
  lastAttemptAt: number; // ms epoch of the last such attempt
  backoffLogged: boolean; // the "backoff" log line is written once
}

// Pure decision. `lastActiveTs` is agents.last_seen_active_ts (ms) or null.
export function nudgeDecision(
  prev: NudgeState | undefined,
  newestUnreadId: number,
  lastActiveTs: number | null
): { nudge: boolean; state: NudgeState } {
  const fresh: NudgeState = {
    newestUnreadId,
    attempts: 0,
    lastAttemptAt: 0,
    backoffLogged: false,
  };
  if (!prev) return { nudge: true, state: fresh };
  if (newestUnreadId > prev.newestUnreadId) return { nudge: true, state: fresh };
  if (lastActiveTs !== null && prev.attempts > 0 && lastActiveTs > prev.lastAttemptAt) {
    return { nudge: true, state: fresh };
  }
  return { nudge: prev.attempts < MAX_UNANSWERED_NUDGES, state: prev };
}

// Newest unread message id and last activity stamp for one agent. Mirrors the
// unread filter in selectCandidates. Returns null when nothing is unread.
export function unreadSnapshot(
  db: Database.Database,
  agentId: string
): { newestUnreadId: number; lastActiveTs: number | null } | null {
  const m = db
    .prepare(
      `SELECT MAX(m.id) AS newest FROM messages m
       WHERE m.read = 0
         AND m.from_agent != ?
         AND (m.to_agent = ? OR m.to_agent IS NULL)`
    )
    .get(agentId, agentId) as { newest: number | null } | undefined;
  if (!m || m.newest === null || m.newest === undefined) return null;
  let lastActiveTs: number | null = null;
  try {
    const a = db
      .prepare(`SELECT last_seen_active_ts AS ts FROM agents WHERE id = ?`)
      .get(agentId) as { ts: number | null } | undefined;
    lastActiveTs = a?.ts ?? null;
  } catch {
    // column missing on a pre-v2 database: no activity signal
  }
  return { newestUnreadId: m.newest, lastActiveTs };
}

export interface SchedulerHandle {
  reschedule: () => void;
  stop: () => void;
  tickNow: () => Promise<{ fired: number; skipped: number; failed: number }>; // for tests
}

export function startScheduler(): SchedulerHandle {
  let db: Database.Database | null = null;
  let timer: NodeJS.Timeout | null = null;
  let currentInterval = 0; // minutes
  // In-memory only: a Command Center restart forgets it, which allows at
  // most MAX_UNANSWERED_NUDGES more attempts per terminal.
  const nudgeStates = new Map<string, NudgeState>();
  // tty -> iTerm2 ownership, for agents registered without terminal_app.
  const ttyLookups = new Map<string, TtyLookupEntry>();

  const openDb = (): Database.Database => {
    if (!db) db = new Database(DB_PATH, { readonly: true });
    return db;
  };

  // One tick at a time: dispatch is async, so a slow tick must not overlap
  // the next one.
  let tickInProgress = false;
  const tick = async (): Promise<{ fired: number; skipped: number; failed: number }> => {
    const summary = { fired: 0, skipped: 0, failed: 0 };
    if (tickInProgress) {
      logLine(`skip-tick: previous tick still in flight`);
      return summary;
    }
    tickInProgress = true;
    try {
      return await runTick(summary);
    } finally {
      tickInProgress = false;
    }
  };
  const runTick = async (
    summary: { fired: number; skipped: number; failed: number }
  ): Promise<{ fired: number; skipped: number; failed: number }> => {
    let candidates: NudgeCandidate[];
    try {
      candidates = selectCandidates(openDb());
    } catch (e: any) {
      logLine(`tick-error: ${e?.message ?? String(e)}`);
      return summary;
    }
    if (candidates.length === 0) {
      nudgeStates.clear();
      return summary;
    }

    for (const c of candidates) {
      // Just-in-time recheck. selectCandidates snapshots the candidate set
      // once, but the dispatch loop runs serially with ~600ms-3s per
      // osascript call. With a shared broadcast row (single `read` flag for
      // all recipients), the first agent to consume it via readInbox or a
      // Stop hook flips read=1 globally — leaving subsequent candidates in
      // this tick's snapshot pointing at no actual unread mail. Without the
      // recheck, we'd type "check for updates" into terminals whose inbox
      // is now empty (spurious-check-for-updates symptom).
      let stillEligible: boolean;
      try {
        stillEligible = hasUnreadMail(openDb(), c.id);
      } catch (e: any) {
        // Fail-open: treat DB errors as eligible, mirroring the project's
        // stated hook posture. If the DB is truly broken, injectKeystroke
        // will fail too and be logged there.
        logLine(
          `recheck-error role=${c.role} tty=${c.tty} error="${e?.message ?? String(e)}"`
        );
        stillEligible = true;
      }
      if (!stillEligible) {
        summary.skipped++;
        logLine(
          `skip-recheck role=${c.role} tty=${c.tty} reason="inbox drained mid-tick"`
        );
        continue;
      }

      // Backoff: stop after a few attempts for the same unread mail.
      let state: NudgeState | undefined;
      try {
        const snap = unreadSnapshot(openDb(), c.id);
        if (snap) {
          const d = nudgeDecision(
            nudgeStates.get(c.id),
            snap.newestUnreadId,
            snap.lastActiveTs
          );
          state = d.state;
          nudgeStates.set(c.id, state);
          if (!d.nudge) {
            summary.skipped++;
            if (!state.backoffLogged) {
              state.backoffLogged = true;
              logLine(
                `backoff role=${c.role} tty=${c.tty} attempts=${state.attempts} reason="unanswered; waiting for a new message or terminal activity"`
              );
            }
            continue;
          }
        }
      } catch (e: any) {
        // Fail-open, same posture as the recheck above.
        logLine(
          `backoff-error role=${c.role} tty=${c.tty} error="${e?.message ?? String(e)}"`
        );
      }

      const app = await resolveTerminalApp(c, ttyLookups);
      if (app === LOOKUP_PENDING) {
        // Nothing typed and no attempt counted; tried again next tick.
        summary.skipped++;
        logLine(`skip role=${c.role} tty=${c.tty} reason="tty-lookup pending"`);
        continue;
      }
      const target = app === c.terminal_app ? c : { ...c, terminal_app: app };
      const result = await injectKeystrokeAsync(target, NUDGE_TEXT);
      // "ok" and "unknown" may both have typed into the terminal, so both
      // count toward the limit. "fail" and "skip" typed nothing.
      if (state && (result === "ok" || result === "unknown")) {
        state.attempts++;
        state.lastAttemptAt = Date.now();
      }
      if (result === "ok") {
        summary.fired++;
        logLine(
          `fired role=${c.role} tty=${c.tty} terminal_app=${target.terminal_app}${target === c ? "" : " (looked up by tty)"}`
        );
      } else if (result === "skip") {
        summary.skipped++;
      } else {
        summary.failed++;
      }
    }

    // Forget agents that are no longer candidates (inbox read, or gone).
    const live = new Set(candidates.map((c) => c.id));
    for (const id of nudgeStates.keys()) {
      if (!live.has(id)) nudgeStates.delete(id);
    }

    // Tick summary makes the broadcast race observable. A healthy directed-
    // mail tick looks like `candidates=3 fired=3 skipped=0`. A broadcast
    // cascade with race losses looks like `candidates=14 fired=1 skipped=13`
    // — that pattern is the smoking-gun fingerprint.
    if (candidates.length > 0) {
      logLine(
        `tick-summary candidates=${candidates.length} fired=${summary.fired} skipped=${summary.skipped} failed=${summary.failed}`
      );
    }
    return summary;
  };

  const reschedule = (): void => {
    const settings: SchedulerSettings = readSchedulerSettings();
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    currentInterval = settings.intervalMin;
    if (!settings.enabled) {
      logLine(`reschedule: disabled`);
      return;
    }
    const ms = settings.intervalMin * 60 * 1000;
    timer = setInterval(() => {
      tick().catch((e: any) => logLine(`tick-uncaught: ${e?.message ?? String(e)}`));
    }, ms);
    logLine(`reschedule: enabled, intervalMin=${settings.intervalMin}`);
  };

  const stop = (): void => {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (db) {
      try {
        db.close();
      } catch {
        // ignore
      }
      db = null;
    }
  };

  reschedule();
  return { reschedule, stop, tickNow: tick };
}
