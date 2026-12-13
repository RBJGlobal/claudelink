// Context-hygiene watcher — monitors each live agent's CURRENT context
// occupancy (read from its Claude Code transcript) and, at a threshold, nudges
// /compact so the agent stops re-reading a huge context every turn. The meter
// showed the burn is ~97% cache-reads (re-sent context); this automates the
// manual /compact discipline a human can't sustain across 15-20 terminals.
//
// SAFETY POSTURE (this types into LIVE terminals once armed):
//   - mode "observe" (default): detect + log "would-nudge" + project savings.
//     NEVER injects. Zero risk to the working fleet.
//   - mode "inject" (ARMED, founder-gated): types s.message (default /compact)
//     into a terminal ONLY when ALL gates hold — economic (perTurnCost over
//     threshold) + fresh consent (a signal_checkpoint within K real turns) +
//     idle (last turn ENDED, not mid-turn) + verified handoff + not an
//     ambiguous shared-repo session. With oneShot (default), it fires once then
//     auto-disables (latch) so arming can't become a standing fleet loop.
//   - Settings default to enabled=false: nothing runs/injects until the
//     operator explicitly enables + flips mode to inject.
//
// Detection metric: a turn's input-side tokens (input + cache_read +
// cache_creation) = the prompt size being re-sent = context occupancy.
// Verified empirically to grow monotonically turn-over-turn (no sawtooth), so
// a single-tick read is a stable signal.

import fs from "fs";
import path from "path";
import os from "os";
import Database from "better-sqlite3";
import { NexusDB } from "./db.js";
import {
  cwdForPid,
  projectIdFromCwd,
  PROJECTS_DIR,
  MAX_CACHE_READ_PER_MTOK,
  cacheReadPricePerMtok,
  effectiveContextWindow,
} from "./usage-reader.js";
import {
  readContextWatcherSettings,
  compactChecked,
  writeContextWatcherSettings,
  ContextWatcherSettings,
  WatcherMode,
} from "./context-watcher-settings.js";
import { injectKeystrokeAsync, KEYSTROKE_SOFT_LIMIT_MS, NudgeCandidate } from "./scheduler.js";
import { notifyAsync, osaCanStart } from "./osascript.js";
import { verifyHandoff } from "./compact-executor.js";
import { decideCompactAction, firedAtAfter, inFireQuiet } from "./compact-decision.js";
import { decideManualAction } from "./manual-decision.js";
import { isAgentAlive } from "./liveness.js";
import { scanLines, withTimeLimit, TimeLimitError } from "./line-scan.js";

const NEXUS_DIR = path.join(os.homedir(), ".claudelink");
const DB_PATH = path.join(NEXUS_DIR, "nexus.db");
const LOG_PATH = path.join(NEXUS_DIR, "context-watcher.log");

// Time limits for transcript reads (see src/line-scan.ts for why). Measured
// 2026-12-06 on an unloaded machine: a cold read of a 913 MB transcript took
// about 4 s (econ) and 3 s (arm gate). 30 s leaves room for a loaded machine;
// a read that passes it is logged with its byte counts and skipped this tick.
export const ECON_SCAN_LIMIT_MS = 30_000;
// Outer bound on one latestTurnEconomics call: its own scan plus any wait for
// a scan of the same file already running.
export const ECON_CALL_LIMIT_MS = ECON_SCAN_LIMIT_MS + 5_000;
export const ARM_GATE_LIMIT_MS = 30_000;
export const OPPORTUNITY_FILE_LIMIT_MS = 30_000;

// Watcher health, read by the Command Center (/api/heartbeat and /api/state)
// so a stuck tick is visible even when other endpoints are slow.
export interface ContextWatcherHealth {
  tickInFlightSince: number | null; // epoch ms, null when no tick is running
  step: string | null; // what the running tick is waiting on
  stalled: boolean; // in flight longer than its worst-case bound
  stallLimitMs: number | null;
  // Several ticks in a row in which every transcript read hit its time limit:
  // ticks finish, but no terminal is being checked.
  readsFailing: boolean;
}
let readsFailing = false;
let watcherHealth: ContextWatcherHealth = {
  tickInFlightSince: null,
  step: null,
  stalled: false,
  stallLimitMs: null,
  readsFailing: false,
};
export function getContextWatcherHealth(): ContextWatcherHealth {
  return { ...watcherHealth, readsFailing };
}
// Consecutive ticks with read failures and no successful read before the
// readsFailing alarm is raised.
export const READS_FAILING_TICKS = 3;


// Worst case for one tick when every read hits its limit: per live agent one
// econ call, up to two arm-gate reads (manual pass and inject pass) and two
// keystroke waits (manual pass and inject pass), plus a minute. A tick running
// longer than this is stuck on something unbounded.
export function tickStallLimitMs(liveAgents: number): number {
  return Math.max(
    5 * 60_000,
    liveAgents * (ECON_CALL_LIMIT_MS + 2 * ARM_GATE_LIMIT_MS + 2 * KEYSTROKE_SOFT_LIMIT_MS) + 60_000
  );
}

function notifyStall(message: string): void {
  if (process.env.CLAUDELINK_NO_NOTIFY === "1") return;
  // Never kills the osascript at a time limit (see osascript.ts).
  notifyAsync(message, "ClaudeLink");
}

function logLine(line: string): void {
  try {
    fs.appendFileSync(LOG_PATH, `${new Date().toISOString()} ${line}\n`);
  } catch {
    /* logging never breaks the watcher */
  }
}

// Per-tick gate-status log — emitted FOR EVERY LIVE AGENT every tick, including
// agents that exited early (no session, below occupancy threshold, etc.). The
// instrument-first principle: you cannot tune what you cannot see. A single
// physical line per agent per tick with every gate's current state plus a
// `decision=` keyword that the operator can grep for.
//
// Backward compatibility for existing log greps: the line embeds
// `decision=would-nudge`, `decision=inject-ARMED-FIRE`, `decision=inject-skip-*`
// etc. — anyone grepping for those keywords still matches. The old standalone
// `would-nudge` / `inject-skip` / `ARMED-FIRE` lines are folded into this one.
export interface GateStatusFields {
  role: string;
  agent_id: string;
  mode: WatcherMode;
  decision: string;
  reason?: string;
  context?: number;
  occupancy_pct?: number; // 0-100, one-decimal precision in the log
  model?: string;
  per_turn_usd?: number;
  turns_per_hr?: number;
  progressing?: boolean;
  signal_age_min?: number | null; // null sentinel logs as "none"
  signal_age_turns?: number;
  safe_to_clear?: 0 | 1;
  economic_gate?: boolean;
  ambiguous?: boolean;
  allowlisted?: boolean;
  idle?: boolean;
  fresh_consent?: boolean;
  handoff_ok?: boolean;
  net_saved_usd?: number;
}

function shortModel(m: string): string {
  return m.replace(/^claude-/, "");
}

// Exported for testability — log shape regressions silently break operator
// analysis tooling, so pinning the schema is worth the small surface area.
export function formatGateStatus(f: GateStatusFields): string {
  const parts: string[] = [
    "gate-status",
    `role=${f.role}`,
    `agent_id=${f.agent_id}`,
    `mode=${f.mode}`,
    `decision=${f.decision}`,
  ];
  if (f.reason !== undefined) parts.push(`reason=${f.reason}`);
  if (f.context !== undefined) parts.push(`context=${f.context}`);
  if (f.occupancy_pct !== undefined)
    parts.push(`occupancy_pct=${f.occupancy_pct.toFixed(1)}`);
  if (f.model !== undefined) parts.push(`model=${shortModel(f.model)}`);
  if (f.per_turn_usd !== undefined)
    parts.push(`per_turn_usd=${f.per_turn_usd.toFixed(2)}`);
  if (f.turns_per_hr !== undefined)
    parts.push(`turns_per_hr=${f.turns_per_hr.toFixed(1)}`);
  if (f.progressing !== undefined) parts.push(`progressing=${f.progressing}`);
  if (f.signal_age_min !== undefined)
    parts.push(
      `signal_age_min=${
        f.signal_age_min === null ? "none" : f.signal_age_min.toFixed(1)
      }`
    );
  if (f.signal_age_turns !== undefined)
    parts.push(`signal_age_turns=${f.signal_age_turns}`);
  if (f.safe_to_clear !== undefined)
    parts.push(`safe_to_clear=${f.safe_to_clear}`);
  if (f.economic_gate !== undefined)
    parts.push(`economic_gate=${f.economic_gate}`);
  if (f.ambiguous !== undefined) parts.push(`ambiguous=${f.ambiguous}`);
  if (f.allowlisted !== undefined) parts.push(`allowlisted=${f.allowlisted}`);
  if (f.idle !== undefined) parts.push(`idle=${f.idle}`);
  if (f.fresh_consent !== undefined)
    parts.push(`fresh_consent=${f.fresh_consent}`);
  if (f.handoff_ok !== undefined) parts.push(`handoff_ok=${f.handoff_ok}`);
  if (f.net_saved_usd !== undefined)
    parts.push(`net_saved_usd=${f.net_saved_usd.toFixed(2)}`);
  return parts.join(" ");
}

function logGateStatus(f: GateStatusFields): void {
  logLine(formatGateStatus(f));
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

interface SessionRef {
  file: string;
  ambiguous: boolean; // true if the project dir has >1 recently-active session
}

interface WatchedAgent {
  id: string;
  role: string;
  pid: number;
  tty: string | null;
  terminal_app: string | null;
  pane_id: string | null;
  session_id: string | null;
  transcript_path: string | null;
  checkpoint_ts: number | null;
  checkpoint_safe_to_clear: number;
  checkpoint_handoff_path: string | null;
  checkpoint_consent_ts: number | null;
  // Pending founder-clicked manual override (Command Center). "compact"|"clear"
  // while a handshake is in flight, else NULL. manual_action_ts anchors the
  // request so consent must postdate it and a forgotten request can expire.
  manual_action: "compact" | "clear" | null;
  manual_action_ts: number | null;
}

// Safety-gate freshness for the OBSERVE correlation log. A coarse time window;
// the armed phase uses the precise "within K turns of the signal" test.
const CHECKPOINT_FRESH_MS = 10 * 60 * 1000;

// A pending manual override that never reaches a fire (agent stays busy, never
// consents, terminal closed) expires after this window so a long-forgotten
// click can't fire hours later.
const MANUAL_TTL_MS = 30 * 60 * 1000;

// A terminal whose latest transcript turn is a `user` entry (e.g. parked after a
// /compact, /cost or other local command — the agent never replies to those) is
// invisible to the strict idle gate, which only flips on an assistant turn. For
// the MANUAL override (founder-authorized), treat such a turn as idle-enough
// once it's been quiet this long: an agent genuinely mid-response writes an
// assistant turn within seconds, so this age means "parked", not "in-flight".
const MANUAL_PARKED_SEC = 120;

// The consent ASK typed for a manual /clear. Stronger than the /compact ask: a
// /clear is a full context wipe with NO in-place summary, so consent REQUIRES a
// complete handoff file whose path is passed to signal_checkpoint — the watcher
// verifies that file exists before it ever fires /clear.
const MANUAL_CLEAR_ASK =
  "Manual /clear requested (full context wipe — NO summary is kept). To consent: " +
  "FIRST write a COMPLETE handoff file with everything needed to resume this work, " +
  "THEN call signal_checkpoint with safe_to_clear=true and handoff_path set to that file. " +
  "I will /clear you on the next check ONLY once that handoff is verified. If now is a bad " +
  "moment, call signal_checkpoint with safe_to_clear=false and a one-line note and I'll hold off.";

// Maximum staleness for a v3-captured transcript_path before we treat it as
// suspect and fall back to the heuristic + ambiguous flag. Sessions can be
// replaced under the same TTY without the hook re-firing (Claude Code session
// restart, /resume to a different session, etc.), and the watcher must NOT
// inject /compact into a transcript that the captured path is now wrong about.
// 30 min is generous — a legitimately-active session writes to its transcript
// well within that window; anything older means the agent is idle (no harm in
// falling back) or the path is stale (correct to fall back).
const TRANSCRIPT_STALE_MS = 30 * 60 * 1000;

// Resolve an agent's session transcript. EXACT path (v3): if the hook captured
// this agent's transcript_path, use it directly — unambiguous even in a shared
// repo dir, and the source of truth for injection targeting. Otherwise fall
// back to the most-recent transcript in the project dir (flagged ambiguous when
// the dir has >1 recently-active session, since we can't tell which is whose).
//
// RECENCY CHECK: even when v3 path is captured, verify the file's mtime is
// recent (< TRANSCRIPT_STALE_MS) before trusting it. Otherwise a session that
// was replaced in the same terminal (no re-register fired the hook) could let
// the watcher score gates against a dead transcript and inject /compact into a
// LIVE different session in the same terminal. Stale path → drop to the
// ambiguous heuristic path.
function resolveSession(agent: WatchedAgent): SessionRef | null {
  if (agent.transcript_path) {
    try {
      const st = fs.statSync(agent.transcript_path);
      const ageMs = Date.now() - st.mtimeMs;
      if (ageMs < TRANSCRIPT_STALE_MS) {
        return { file: agent.transcript_path, ambiguous: false };
      }
      // Path exists but is stale — fall through and force the heuristic. If
      // the heuristic picks the same file we'll still treat it as ambiguous
      // (the v3 path was the only authority on non-ambiguity).
    } catch {
      /* fall through to heuristic */
    }
  }
  return mostRecentSession(agent.pid);
}

// The most-recently-modified transcript in an agent's project dir. For a
// single-agent project this is unambiguously that agent's live session; for a
// shared project (several agents in one repo) we flag it ambiguous — observe
// can still read it, but injection must NOT target it until session->agent
// mapping (v3 transcript_path) is populated for that agent.
function mostRecentSession(pid: number): SessionRef | null {
  const cwd = cwdForPid(pid);
  if (!cwd) return null;
  const dir = path.join(PROJECTS_DIR, projectIdFromCwd(cwd));
  let files: { file: string; mtime: number }[];
  try {
    files = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".jsonl"))
      .map((f) => {
        const full = path.join(dir, f);
        return { file: full, mtime: fs.statSync(full).mtimeMs };
      });
  } catch {
    return null;
  }
  if (files.length === 0) return null;
  files.sort((a, b) => b.mtime - a.mtime);
  const recentCutoff = Date.now() - 6 * 60 * 60 * 1000; // 6h
  const recent = files.filter((f) => f.mtime >= recentCutoff);
  return { file: files[0].file, ambiguous: recent.length > 1 };
}

function inputSideTokens(u: any): number {
  return (
    (Number(u.input_tokens) || 0) +
    (Number(u.cache_read_input_tokens) || 0) +
    (Number(u.cache_creation_input_tokens) || 0)
  );
}

interface TurnEconomics {
  contextTokens: number; // input-side tokens of the last real turn = occupancy
  model: string;
  lastTurnTs: number; // epoch ms of the last real turn (activity signal)
  turnsPerHour: number; // burn rate over the recent turns (forward-exposure)
}

// Reads the economic state of a session's most-recent real turns: current
// context occupancy + model (for $/turn pricing) + last activity + recent
// turns/hour (rate-of-burn). Streams the file keeping a small rolling tail.
//
// LATEST-TS GUARD: Claude Code's JSONL transcripts contain interleaved branches
// (resumes/forks) where a later-written line can have an EARLIER timestamp than
// some line earlier in the file. So "the last line in the file" is not the same
// as "the latest turn by time." We must only overwrite contextTokens+model when
// the line's timestamp is >= the latest we've seen — otherwise the economic
// gate compares against stale data from an older branch.
//
// STREAM CLEANUP: try/finally with explicit rl.close() so a transient error
// mid-stream doesn't leak the file handle.
// Exported for testability — the latest-ts guard regression is easy to lose
// without a pinning test.
// INCREMENTAL: this runs for every live agent on every Command Center refresh
// and every watcher tick, and transcripts reach 100MB+. Re-reading each file
// from byte 0 each time pinned a CPU core and made /api/state take 15s+, which
// in turn let stale overlapping responses flip UI checkboxes back. The scan is
// a pure fold over lines, so we keep the fold's state per file and only read
// bytes appended since the last call. A shrunk file (rewrite/rotation) resets.
// A partially written last line is left for the next call. Concurrent calls
// for the same file share one in-flight scan so nothing is folded twice.
interface EconScanState {
  offset: number;
  size: number;
  contextTokens: number | null;
  model: string;
  latestTs: number;
  recentTs: number[];
}
const econScan = new Map<string, EconScanState>();
const econInflight = new Map<string, Promise<void>>();
const RECENT = 20;

function foldEconLine(st: EconScanState, line: string): void {
  // COMPACT-BOUNDARY: a `/compact` writes a `system/compact_boundary` line
  // carrying the real post-compact size in `compactMetadata.postTokens`, but
  // NO `usage` line until the agent's next model turn. On an idle terminal
  // that just compacted, the chronologically-last `usage` line is the stale
  // pre-compact turn — so without this branch we report the pre-compact
  // occupancy (e.g. 164K/82%) until the next turn writes a fresh usage line.
  // Honor the boundary as the latest occupancy datum. Must be checked BEFORE
  // the `"usage"` skip below (the boundary line carries no usage). Same
  // latest-ts guard as usage lines, and the same treatment as the timeline
  // reader (scanFileForTimeline). A real post-compact turn arrives with a
  // later ts and correctly re-overrides — self-healing.
  if (line.indexOf("compact_boundary") !== -1) {
    try {
      const o = JSON.parse(line);
      if (o?.type === "system" && o?.subtype === "compact_boundary") {
        const post = o.compactMetadata?.postTokens;
        const cts = Date.parse(o.timestamp || "");
        if (Number.isFinite(cts) && cts >= st.latestTs && post != null) {
          st.latestTs = cts;
          st.contextTokens = Number(post) || 0;
          // model carries over from the last real turn — a compact cannot
          // occur on a session with no prior model turn, so it stays valid.
        }
        return;
      }
    } catch {
      /* fall through to usage handling */
    }
  }
  if (line.indexOf('"usage"') === -1) return;
  let o: any;
  try {
    o = JSON.parse(line);
  } catch {
    return;
  }
  const msg = o?.message;
  if (!msg?.usage || !msg?.model || msg.model === "<synthetic>") return;
  const ts = Date.parse(o.timestamp || "");
  if (!Number.isFinite(ts)) return;
  if (ts >= st.latestTs) {
    st.latestTs = ts;
    st.contextTokens = inputSideTokens(msg.usage);
    st.model = msg.model;
  }
  st.recentTs.push(ts);
  if (st.recentTs.length > RECENT) st.recentTs.shift();
}

async function advanceEconScan(file: string, limitMs: number): Promise<void> {
  const size = fs.statSync(file).size;
  let st = econScan.get(file);
  if (!st || size < st.offset) {
    st = { offset: 0, size: 0, contextTokens: null, model: "", latestTs: -Infinity, recentTs: [] };
    econScan.set(file, st);
  }
  if (size <= st.offset) return;
  let endsWithNewline = true;
  try {
    const fd = fs.openSync(file, "r");
    const b = Buffer.alloc(1);
    fs.readSync(fd, b, 0, 1, size - 1);
    fs.closeSync(fd);
    endsWithNewline = b[0] === 10;
  } catch {
    /* treat as complete */
  }
  // PROGRESS PER LINE: the offset moves with every folded line, so a read cut
  // off by its time limit keeps what it folded and the next call resumes right
  // after it. No line is folded twice (recentTs would double count otherwise).
  // The last line is held back until the next line proves it complete, or the
  // file ended with a newline when it was measured.
  const scan = st;
  const commit = (line: string): void => {
    foldEconLine(scan, line);
    scan.offset += Buffer.byteLength(line, "utf8") + 1;
  };
  let prev: string | null = null;
  await scanLines(
    file,
    (line) => {
      if (prev !== null) commit(prev);
      prev = line;
    },
    { start: scan.offset, end: size - 1, limitMs, label: "econ" }
  );
  if (prev !== null && endsWithNewline) commit(prev);
  scan.size = size;
}

export async function latestTurnEconomics(
  file: string,
  limitMs: number = ECON_SCAN_LIMIT_MS
): Promise<TurnEconomics | null> {
  // One scan per file at a time. A caller that finds a scan running SHARES its
  // outcome instead of queueing its own scan after it: the result if it
  // finished, its error (e.g. TimeLimitError) if not. Queued scans used to
  // pile up behind a slow read, one per abandoned /api/state poll.
  const running = econInflight.get(file);
  if (running) {
    await running;
  } else {
    const p = advanceEconScan(file, limitMs);
    econInflight.set(file, p);
    try {
      await p;
    } finally {
      econInflight.delete(file);
    }
  }
  const st = econScan.get(file);
  if (!st || st.contextTokens === null) return null;
  const contextTokens = st.contextTokens;
  const model = st.model;
  // Use the by-time latest, not the by-position last, for last-activity too —
  // and sort recentTs so the turns/hour denominator reflects real chronology.
  const recentTs = [...st.recentTs].sort((a, b) => a - b);
  const lastTurnTs = recentTs.length ? recentTs[recentTs.length - 1] : 0;
  // turns/hour over the recent window (guard against a zero/tiny span).
  let turnsPerHour = 0;
  if (recentTs.length >= 2) {
    const spanMs = recentTs[recentTs.length - 1] - recentTs[0];
    if (spanMs > 1000) turnsPerHour = ((recentTs.length - 1) * 3600000) / spanMs;
  }
  return { contextTokens, model, lastTurnTs, turnsPerHour };
}

export interface CompactOpportunity {
  windowDays: number;
  thresholdTokens: number;
  compactBaselineTokens: number;
  flaggedTurns: number;
  // Upper-bound: assumes a compact at threshold and no re-growth. The real soak
  // measures the actual delta; this is the opportunity ceiling.
  excessTokensUpperBound: number;
  estUsdUpperBound: number;
  perProject: { label: string; roles: string[]; flaggedTurns: number; excessTokens: number }[];
}

interface AgentRef {
  role: string;
  pid: number;
}

// Retrospective what-if: across the window, for every turn whose context
// exceeds the threshold, count the excess over the post-compact baseline as
// tokens that would NOT have been re-read had the session compacted at the
// threshold. Deduped across forked sessions (message.id + requestId), same as
// the meter. This is the case-study BASELINE opportunity — explicitly an
// upper bound.
export async function projectCompactOpportunity(
  agents: AgentRef[],
  windowDays = 7,
  thresholdTokens = 200000,
  compactBaselineTokens = 60000
): Promise<CompactOpportunity> {
  const windowStartMs = Date.now() - windowDays * 24 * 60 * 60 * 1000;
  const seen = new Set<string>();

  // Group agents by project dir (dedupe shared repos), same as the meter.
  const byProject = new Map<string, { roles: string[]; cwd: string }>();
  for (const a of agents) {
    const cwd = cwdForPid(a.pid);
    if (!cwd) continue;
    const id = projectIdFromCwd(cwd);
    const e = byProject.get(id) || { roles: [], cwd };
    e.roles.push(a.role);
    byProject.set(id, e);
  }

  let flaggedTurns = 0;
  let excess = 0;
  const perProject: CompactOpportunity["perProject"] = [];

  for (const [id, { roles, cwd }] of byProject) {
    const dir = path.join(PROJECTS_DIR, id);
    let files: string[] = [];
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl")).map((f) => path.join(dir, f));
    } catch {
      continue;
    }
    let pFlagged = 0;
    let pExcess = 0;
    for (const file of files) {
      try {
        if (fs.statSync(file).mtimeMs < windowStartMs) continue;
      } catch {
        continue;
      }
      // Counts from a file whose read passes its time limit are kept up to
      // the cut-off, so that file is under-counted. Display only, not a gate.
      try {
        await scanLines(
          file,
          (line) => {
            if (line.indexOf('"usage"') === -1) return;
            let o: any;
            try {
              o = JSON.parse(line);
            } catch {
              return;
            }
            const msg = o?.message;
            if (!msg?.usage || !msg?.model || msg.model === "<synthetic>") return;
            if (msg.id && o.requestId) {
              const key = msg.id + "::" + o.requestId;
              if (seen.has(key)) return;
              seen.add(key);
            }
            const ts = Date.parse(o.timestamp || "");
            if (!Number.isFinite(ts) || ts < windowStartMs) return;
            const ctx = inputSideTokens(msg.usage);
            if (ctx > thresholdTokens) {
              pFlagged++;
              pExcess += Math.max(0, ctx - compactBaselineTokens);
            }
          },
          { limitMs: OPPORTUNITY_FILE_LIMIT_MS, label: "opportunity" }
        );
      } catch (e: any) {
        logLine(`scan-error ${e?.message ?? String(e)}`);
      }
    }
    if (pFlagged > 0) {
      flaggedTurns += pFlagged;
      excess += pExcess;
      perProject.push({
        label: roles.length === 1 ? roles[0] : `${path.basename(cwd)} (${roles.length} agents)`,
        roles,
        flaggedTurns: pFlagged,
        excessTokens: pExcess,
      });
    }
  }

  perProject.sort((a, b) => b.excessTokens - a.excessTokens);
  return {
    windowDays,
    thresholdTokens,
    compactBaselineTokens,
    flaggedTurns,
    excessTokensUpperBound: excess,
    estUsdUpperBound: (excess * MAX_CACHE_READ_PER_MTOK) / 1_000_000,
    perProject,
  };
}

// Armed-inject safety read: is the agent idle (last turn ENDED, quiet ≥15s,
// not mid-tool-call) and how many real turns has it taken since its consent
// signal? Streams the session transcript once. Used only in the inject path.
//
// LATEST-TS GUARD: same as latestTurnEconomics — JSONL transcripts can have
// branched/resumed lines whose by-position order is not by-time order. The
// idle decision must compare against the chronologically-latest turn, not the
// last line in the file. Without this guard an older "end_turn" line that
// happens to be last in the file lets the gate think the agent is idle while
// the live session is mid-tool-call → /compact lands mid-work.
//
// STREAM CLEANUP: try/finally with explicit rl.close() + input.destroy().
// Exported for testability — gate-lying regressions are the most
// safety-critical thing we can catch in a test.
export async function armGate(
  file: string,
  checkpointTs: number | null,
  limitMs: number = ARM_GATE_LIMIT_MS
): Promise<{
  idle: boolean;
  turnsSinceSignal: number;
  detail: string;
  // The chronologically-latest real turn's type ("user"|"assistant"|"none") and
  // its age in seconds. Exposed so the manual-override path can recognize a
  // terminal PARKED after a local command (latest=user, no assistant reply) as
  // idle-enough — the strict idle gate only ever flips on an assistant turn.
  latestType: string;
  ageSec: number;
}> {
  // Declared with a cast: it is assigned inside the scanLines callback, which
  // TypeScript's flow analysis cannot see, so a plain `= null` narrows to never.
  let latest = null as {
    type: string;
    stop: string | null;
    ts: number;
    toolUse: boolean;
  } | null;
  let turnsSince = 0;
  // Time-limited (src/line-scan.ts). A read that passes the limit THROWS
  // TimeLimitError: callers treat that as "not idle" and act on nothing.
  await scanLines(
    file,
    (line) => {
      if (line.indexOf('"type"') === -1) return;
      let o: any;
      try {
        o = JSON.parse(line);
      } catch {
        return;
      }
      if (o.type !== "user" && o.type !== "assistant") return;
      const m = o.message || {};
      let toolUse = false;
      if (Array.isArray(m.content))
        for (const b of m.content) if (b && b.type === "tool_use") toolUse = true;
      const ts = Date.parse(o.timestamp || "");
      if (!Number.isFinite(ts)) return;
      if (latest === null || ts >= latest.ts) {
        latest = { type: o.type, stop: m.stop_reason ?? null, ts, toolUse };
      }
      if (checkpointTs != null && ts > checkpointTs) turnsSince++;
    },
    { limitMs, label: "arm-gate" }
  );
  if (!latest)
    return {
      idle: false,
      turnsSinceSignal: 999,
      detail: "no real turns",
      latestType: "none",
      ageSec: Infinity,
    };
  const ageSec = (Date.now() - latest.ts) / 1000;
  const idle =
    latest.type === "assistant" &&
    (latest.stop === "end_turn" || latest.stop === "stop_sequence") &&
    !latest.toolUse &&
    ageSec >= 15;
  return {
    idle,
    turnsSinceSignal: turnsSince,
    detail: `last=${latest.type}/${latest.stop} age=${ageSec.toFixed(0)}s turnsSinceSignal=${turnsSince}`,
    latestType: latest.type,
    ageSec,
  };
}

interface SessionState {
  lastNudgedAt: number;
  nudgeCount: number;
  // T1 handshake: last time we typed the consent ASK to this agent. Throttles
  // re-asking (NOT firing) — firing rests on durable DB consent, not this.
  lastAskedAt: number;
  // Last time a /compact or /clear keystroke was typed (or may have been).
  // Starts the short post-fire quiet period for the ASK.
  lastFiredAt?: number;
}

export interface ContextWatcherHandle {
  reschedule: () => void;
  stop: () => void;
  tickNow: () => Promise<{ checked: number; flagged: number; wouldNudge: number; injected: number }>;
}

export function startContextWatcher(): ContextWatcherHandle {
  // SELF-SUFFICIENT MIGRATION. The watcher reads schema-v5 columns
  // (checkpoint_consent_ts) through raw readonly handles and never migrates on
  // its own. Its host (ui-server) doesn't construct a NexusDB either, so absent
  // this, the column would exist only if a NEW-code claudelink-server happened
  // to boot first — a deploy-order race that would make every tick throw "no
  // such column" and silently kill the watcher. Constructing a NexusDB once
  // runs migrations idempotently against the same DB, then we close it and rely
  // on the raw handles. Fail-open: a migration error is logged, not thrown.
  try {
    const migrator = new NexusDB();
    migrator.close();
  } catch (e: any) {
    logLine(`startup-migration-failed: ${e?.message ?? String(e)}`);
  }

  let db: Database.Database | null = null;
  let timer: NodeJS.Timeout | null = null;
  let tickInProgress = false;
  const state = new Map<string, SessionState>();

  const openDb = (): Database.Database => {
    if (!db) db = new Database(DB_PATH, { readonly: true });
    return db;
  };

  // Separate WRITABLE handle, opened lazily, used only to consume an agent's
  // /compact consent after firing (reset safe_to_clear→0, clear the anchor) so
  // one yes maps to one compact. The main handle stays readonly by design; WAL
  // tolerates a concurrent reader + this writer.
  let writeDb: Database.Database | null = null;
  const consumeConsent = (agentId: string): void => {
    try {
      if (!writeDb) {
        writeDb = new Database(DB_PATH);
        // Match NexusDB: tolerate brief contention with the MCP servers that
        // also write this DB (register / setCheckpoint / messages).
        writeDb.pragma("busy_timeout = 5000");
      }
      writeDb
        .prepare(
          `UPDATE agents SET checkpoint_safe_to_clear = 0, checkpoint_consent_ts = NULL WHERE id = ?`
        )
        .run(agentId);
    } catch (e: any) {
      logLine(`consume-consent-failed ${agentId}: ${e?.message ?? String(e)}`);
    }
  };

  // Clear a pending manual override after firing or expiring it, on the same
  // writable handle. One click → one action; the column must not survive a fire.
  const clearManualAction = (agentId: string): void => {
    try {
      if (!writeDb) {
        writeDb = new Database(DB_PATH);
        writeDb.pragma("busy_timeout = 5000");
      }
      writeDb
        .prepare(
          `UPDATE agents SET manual_action = NULL, manual_action_ts = NULL WHERE id = ?`
        )
        .run(agentId);
    } catch (e: any) {
      logLine(`clear-manual-failed ${agentId}: ${e?.message ?? String(e)}`);
    }
  };

  const liveAgents = (): WatchedAgent[] => {
    const rows = openDb()
      .prepare(
        `SELECT id, role, pid, tty, terminal_app, pane_id, session_id, transcript_path,
                checkpoint_ts, checkpoint_safe_to_clear, checkpoint_handoff_path,
                checkpoint_consent_ts, manual_action, manual_action_ts, last_seen
           FROM agents`
      )
      .all() as WatchedAgent[];
    return rows.filter((r) => isAgentAlive(r));
  };

  // WATCHDOG. Every await a tick reaches is time-limited, so a tick always
  // finishes; this only RAISES THE ALARM if that ever stops being true (the
  // 2026-12-05 hang went unnoticed for ~12 h). It never aborts or restarts a
  // tick, so it adds no path that could type into a terminal. Checked on each
  // skipped interval; alerts once per stuck tick.
  // Monotonic clock: wall time jumps across laptop sleep and would read a
  // tick that spans a sleep as stuck.
  let tickStartedAt = 0;
  let stallLimitMs = tickStallLimitMs(0);
  let stallAlerted = false;
  // Per-tick read outcomes for the readsFailing alarm.
  let readsOk = 0;
  let readLimitHits = 0;
  let failingTicks = 0;
  const countRead = (e?: unknown): void => {
    if (e === undefined) readsOk++;
    else if (e instanceof TimeLimitError) readLimitHits++;
  };
  // The agent row as it is NOW. The tick reads rows once at its start and a
  // transcript read can take up to its time limit, so decisions after a read
  // use a fresh row (consent, manual click) and a fresh clock.
  const reloadAgent = (id: string): WatchedAgent | null => {
    const row = openDb()
      .prepare(
        `SELECT id, role, pid, tty, terminal_app, pane_id, session_id, transcript_path,
                checkpoint_ts, checkpoint_safe_to_clear, checkpoint_handoff_path,
                checkpoint_consent_ts, manual_action, manual_action_ts, last_seen
           FROM agents WHERE id = ?`
      )
      .get(id) as WatchedAgent | undefined;
    return row && isAgentAlive(row) ? row : null;
  };
  // Fields whose change during the read means the read's idle verdict does
  // not cover the fresh row: a consent given during the read (it must be
  // matched by an idle read taken AFTER it, i.e. next tick) and anything that
  // decides where the keystroke goes. Any change skips this agent for this
  // tick, which only ever makes the watcher do less.
  const changedDuringRead = (old: WatchedAgent, fresh: WatchedAgent): string | null => {
    const keys: (keyof WatchedAgent)[] = [
      "checkpoint_consent_ts",
      "checkpoint_safe_to_clear",
      "transcript_path",
      "session_id",
      "tty",
      "terminal_app",
      "pane_id",
      "pid",
    ];
    for (const k of keys) if (old[k] !== fresh[k]) return String(k);
    return null;
  };
  const setStep = (step: string): void => {
    watcherHealth.step = step;
  };

  const tick = async () => {
    const summary = { checked: 0, flagged: 0, wouldNudge: 0, injected: 0 };
    if (tickInProgress) {
      const inFlightMs = performance.now() - tickStartedAt;
      logLine(
        `skip-tick: previous tick still in flight for ${Math.round(inFlightMs / 1000)}s ` +
          `(step=${watcherHealth.step ?? "none"})`
      );
      if (!stallAlerted && inFlightMs > stallLimitMs) {
        stallAlerted = true;
        watcherHealth.stalled = true;
        logLine(
          `tick-stalled: in flight ${Math.round(inFlightMs / 1000)}s, bound ` +
            `${Math.round(stallLimitMs / 1000)}s, step=${watcherHealth.step ?? "none"}. ` +
            `Auto-compact checks are not running.`
        );
        notifyStall(
          "Auto-compact checks are stuck. Restart the Command Center: claudelink ui --stop, then claudelink ui."
        );
      }
      return summary;
    }
    tickInProgress = true;
    tickStartedAt = performance.now();
    stallAlerted = false;
    readsOk = 0;
    readLimitHits = 0;
    watcherHealth = {
      tickInFlightSince: Date.now(),
      step: "start",
      stalled: false,
      stallLimitMs,
      readsFailing: false,
    };
    try {
      const s = readContextWatcherSettings();
      if (!s.enabled) return summary;
      let now = Date.now();
      const cooldownMs = s.cooldownMin * 60 * 1000;
      const live = liveAgents();
      stallLimitMs = tickStallLimitMs(live.length);
      watcherHealth.stallLimitMs = stallLimitMs;

      // ── MANUAL OVERRIDES ──────────────────────────────────────────────────
      // Founder-clicked Compact/Clear from the Command Center, handled in their
      // own pass — fully independent of the occupancy / economics / allowlist /
      // mode machinery below. A click is explicit per-terminal authorization, so
      // those gates are bypassed; only the SAFETY gates remain (idle, a GENUINE
      // consent that POSTDATES the click, a verified handoff for /clear, and no
      // ambiguous session at FIRE time) plus a TTL so a forgotten click never
      // fires later. Ambiguity does NOT block the ASK — a parked terminal reads
      // ambiguous, and the ask (typed by exact tty) is what wakes it.
      // Same ask + keystroke path as the autonomous handshake.
      for (let a of live) {
        const manual = a.manual_action;
        if (manual !== "compact" && manual !== "clear") continue;

        const ckMin: number | null =
          a.checkpoint_ts != null ? (now - a.checkpoint_ts) / 60000 : null;
        const requestedTs = a.manual_action_ts ?? now;
        let ageMs = now - requestedTs;
        const st =
          state.get(a.id) || { lastNudgedAt: 0, nudgeCount: 0, lastAskedAt: 0 };

        const session = resolveSession(a);
        if (!session) {
          // Can't target it (no live transcript) — keep pending until the TTL
          // mops it up, but log loudly so a click that "did nothing" is visible.
          if (ageMs > MANUAL_TTL_MS) {
            clearManualAction(a.id);
            logLine(`manual-expired ${a.role} action=${manual} (no session)`);
          }
          logGateStatus({
            role: a.role,
            agent_id: a.id,
            mode: s.mode,
            decision: "manual-skip-no-session",
            reason: `${manual}: no live session to target (kept until ttl)`,
            signal_age_min: ckMin,
            safe_to_clear: a.checkpoint_safe_to_clear === 1 ? 1 : 0,
          });
          continue;
        }

        let ag: Awaited<ReturnType<typeof armGate>>;
        try {
          setStep(`${a.role}:manual-arm-gate`);
          ag = await armGate(session.file, a.checkpoint_ts);
          countRead();
        } catch (e: any) {
          countRead(e);
          // Idle state unknown: act on nothing. Same TTL mop-up as above so a
          // click on a terminal whose transcript can't be read still expires.
          if (ageMs > MANUAL_TTL_MS) {
            clearManualAction(a.id);
            logLine(`manual-expired ${a.role} action=${manual} (gate read failed)`);
          }
          logGateStatus({
            role: a.role,
            agent_id: a.id,
            mode: s.mode,
            decision: "manual-skip-gate-error",
            reason: `${manual}: ${e?.message ?? String(e)} (kept until ttl)`,
            ambiguous: session.ambiguous,
            signal_age_min: ckMin,
            safe_to_clear: a.checkpoint_safe_to_clear === 1 ? 1 : 0,
          });
          continue;
        }
        // Decide on the row and clock as they are after the read: a click the
        // operator cancelled or replaced during the read is not acted on.
        now = Date.now();
        {
          const fresh = reloadAgent(a.id);
          const changed = !fresh
            ? "agent gone"
            : fresh.manual_action !== manual || fresh.manual_action_ts !== a.manual_action_ts
              ? "manual_action"
              : changedDuringRead(a, fresh);
          if (changed) {
            logGateStatus({
              role: a.role,
              agent_id: a.id,
              mode: s.mode,
              decision: "manual-skip-changed",
              reason: `${manual}: ${changed} changed during the transcript read`,
              signal_age_min: ckMin,
              safe_to_clear: a.checkpoint_safe_to_clear === 1 ? 1 : 0,
            });
            continue;
          }
          a = fresh!;
        }
        ageMs = now - requestedTs;
        const handoffOk =
          !!a.checkpoint_handoff_path &&
          verifyHandoff(a.checkpoint_handoff_path).ok;
        // Relaxed idle for the founder-authorized override: strict idle, OR a
        // terminal parked after a local command (latest=user, quiet > the parked
        // threshold). Safe — the ASK only queues into the input buffer, and FIRE
        // still needs a POSTDATED genuine consent, which requires the agent to
        // have produced an assistant turn (the signal_checkpoint call) first.
        const parkedAfterUser =
          ag.latestType === "user" && ag.ageSec >= MANUAL_PARKED_SEC;
        const idleEnough = ag.idle || parkedAfterUser;

        const action = decideManualAction({
          requested: manual,
          idle: idleEnough,
          ambiguous: session.ambiguous,
          safeToClear: a.checkpoint_safe_to_clear === 1,
          consentTs: a.checkpoint_consent_ts,
          requestedTs,
          handoffOk,
          // The watcher owns the ask, so lastAskedAt is the only ask clock —
          // requestedTs must NOT be reused here or the first prompt waits a full
          // cooldown after the click.
          msSinceLastAsk: st.lastAskedAt > 0 ? now - st.lastAskedAt : null,
          askCooldownMs: cooldownMs,
          fireQuiet: inFireQuiet(st.lastFiredAt ?? 0, now),
          ageMs,
          ttlMs: MANUAL_TTL_MS,
        });

        const candidate: NudgeCandidate = {
          id: a.id,
          role: a.role,
          tty: a.tty || "",
          terminal_app: a.terminal_app,
          pane_id: a.pane_id,
          pid: a.pid,
        };
        const detail = parkedAfterUser ? `${ag.detail} parked=true` : ag.detail;
        const mFields: Partial<GateStatusFields> = {
          role: a.role,
          agent_id: a.id,
          mode: s.mode,
          idle: idleEnough,
          ambiguous: session.ambiguous,
          handoff_ok: handoffOk,
          signal_age_min: ckMin,
          signal_age_turns: ag.turnsSinceSignal,
          safe_to_clear: a.checkpoint_safe_to_clear === 1 ? 1 : 0,
        };

        if (action.kind === "skip") {
          if (action.reason === "expired") {
            clearManualAction(a.id);
            logLine(`manual-expired ${a.role} action=${manual}`);
          }
          logGateStatus({
            ...(mFields as GateStatusFields),
            decision: "manual-skip",
            reason: `${manual}: ${action.reason} (${detail})`,
          });
          continue;
        }

        if (action.kind === "ask") {
          const askMsg = manual === "clear" ? MANUAL_CLEAR_ASK : s.askMessage;
          const result = await injectKeystrokeAsync(candidate, askMsg);
          // Arm the re-ask cooldown only when the prompt actually landed (ok), or
          // can never land (skip = unsupported terminal — permanent, don't retry
          // every tick). A "fail" is a TRANSIENT iTerm2 timeout (osascript queued
          // behind TUI rendering); leave lastAskedAt untouched so the NEXT tick
          // (~30s) retries instead of stalling a full cooldown — bounded by the
          // manual TTL. Without this, one timed-out inject silently parks the
          // terminal for the whole cooldown.
          if (result !== "fail" && result !== "unknown") st.lastAskedAt = now; // a duplicate ASK is harmless, a stalled ask is not: retry on unknown
          state.set(a.id, st);
          logGateStatus({
            ...(mFields as GateStatusFields),
            decision: "manual-ask-consent",
            reason: `${manual}: asked for consent result=${result}`,
          });
          continue;
        }

        // action.kind === "fire" — postdated consent + idle (+ verified handoff
        // for /clear). CONSUME consent and CLEAR the request only on a successful
        // keystroke, so one yes maps to one action and a failed inject is retried
        // next tick instead of silently dropped.
        const result = await injectKeystrokeAsync(candidate, action.command);
        // "unknown" = osascript timed out but iTerm may have typed it. Treat as
        // fired: retrying is what typed /compact repeatedly. One click, one try.
        if (result === "ok" || result === "unknown") {
          consumeConsent(a.id);
          clearManualAction(a.id);
          summary.injected++;
        }
        st.lastFiredAt = firedAtAfter(result, now, st.lastFiredAt ?? 0);
        state.set(a.id, st);
        logGateStatus({
          ...(mFields as GateStatusFields),
          decision: "manual-FIRE",
          reason:
            `action=${action.command} result=${result} ` +
            (result === "ok"
              ? "consumed=consent cleared=manual"
              : "(kept pending — retry next tick)"),
        });
        continue;
      }

      for (let a of live) {
        if (a.manual_action === "compact" || a.manual_action === "clear")
          continue; // owned by the manual-override pass above
        summary.checked++;

        // Common header — every emitted gate-status line carries these.
        const ckMinNum: number | null =
          a.checkpoint_ts != null ? (now - a.checkpoint_ts) / 60000 : null;
        const safetyFresh =
          a.checkpoint_ts != null && now - a.checkpoint_ts < CHECKPOINT_FRESH_MS;

        const session = resolveSession(a);
        if (!session) {
          logGateStatus({
            role: a.role,
            agent_id: a.id,
            mode: s.mode,
            decision: "skip-no-session",
            reason: "resolveSession returned null (no transcript dir / stale path / no live session)",
            signal_age_min: ckMinNum,
            safe_to_clear: a.checkpoint_safe_to_clear === 1 ? 1 : 0,
          });
          continue;
        }

        let econ: TurnEconomics | null;
        try {
          setStep(`${a.role}:econ`);
          econ = await withTimeLimit(
            latestTurnEconomics(session.file),
            ECON_CALL_LIMIT_MS,
            "econ-call"
          );
          countRead();
          now = Date.now();
        } catch (e: any) {
          countRead(e);
          logGateStatus({
            role: a.role,
            agent_id: a.id,
            mode: s.mode,
            decision: "skip-econ-error",
            reason: e?.message ?? String(e),
            ambiguous: session.ambiguous,
            signal_age_min: ckMinNum,
            safe_to_clear: a.checkpoint_safe_to_clear === 1 ? 1 : 0,
          });
          continue;
        }
        if (econ === null) {
          logGateStatus({
            role: a.role,
            agent_id: a.id,
            mode: s.mode,
            decision: "skip-no-econ",
            reason: "no real assistant-with-usage turns in transcript",
            ambiguous: session.ambiguous,
            signal_age_min: ckMinNum,
            safe_to_clear: a.checkpoint_safe_to_clear === 1 ? 1 : 0,
          });
          continue;
        }

        // PROPORTIONAL OCCUPANCY TRIGGER (Stage 0 replacement for the
        // model-blind dollar gate). Compares current context tokens against
        // this model's window: e.g. 100K input-side tokens on a 200K-window
        // model = 50% occupancy, which is the default arming threshold. The
        // dollar value is still computed for observability but no longer
        // arms by itself.
        const windowTokens = effectiveContextWindow(econ.model, econ.contextTokens);
        const occupancyFrac = econ.contextTokens / windowTokens;
        const occupancyPct = occupancyFrac * 100;
        const cacheReadPrice = cacheReadPricePerMtok(econ.model);
        const perTurnCostUsd = (econ.contextTokens * cacheReadPrice) / 1_000_000;

        if (occupancyFrac <= s.contextOccupancyThreshold) {
          logGateStatus({
            role: a.role,
            agent_id: a.id,
            mode: s.mode,
            decision: "below-threshold",
            context: econ.contextTokens,
            occupancy_pct: occupancyPct,
            model: econ.model,
            per_turn_usd: perTurnCostUsd,
            turns_per_hr: econ.turnsPerHour,
            ambiguous: session.ambiguous,
            signal_age_min: ckMinNum,
            safe_to_clear: a.checkpoint_safe_to_clear === 1 ? 1 : 0,
          });
          continue;
        }
        summary.flagged++;

        // Per-agent throttle state, keyed by agent_id (NOT role): duplicate
        // live roles must not share one cooldown/ask counter. The cooldown is
        // applied per-branch below — it throttles ASKING (and observe nudges),
        // never the FIRE, which rests on durable DB consent.
        const st = state.get(a.id) || { lastNudgedAt: 0, nudgeCount: 0, lastAskedAt: 0 };

        // ── DECISION (fires): only act when forward savings clearly beat the
        // handshake overhead, AND the session is actively progressing (else a
        // session about to idle pays overhead for nothing), weighting rate-of-burn.
        const activelyProgressing = now - econ.lastTurnTs < s.activeWindowMin * 60 * 1000;
        // Forward exposure horizon: rate-of-burn over the active window (how many
        // more turns we'd expect to re-read this context before a natural stop).
        // Conservative: cap at the turns the active window could hold.
        const horizonTurns = Math.max(1, Math.min(
          (econ.turnsPerHour * s.activeWindowMin) / 60,
          s.activeWindowMin // hard cap so a runaway rate can't inflate savings
        ));
        const savedTokensPerTurn = Math.max(0, econ.contextTokens - s.compactBaselineTokens);
        const forwardSavedTokens = savedTokensPerTurn * horizonTurns;
        const netSavedTokens = forwardSavedTokens - s.handshakeOverheadTokens;
        const netSavedUsd = (netSavedTokens * cacheReadPrice) / 1_000_000;
        const netPositive = netSavedTokens > 0;
        const economicGreen = activelyProgressing && netPositive;

        // Common fields shared by every remaining decision branch.
        const commonFields: Partial<GateStatusFields> = {
          role: a.role,
          agent_id: a.id,
          mode: s.mode,
          context: econ.contextTokens,
          occupancy_pct: occupancyPct,
          model: econ.model,
          per_turn_usd: perTurnCostUsd,
          turns_per_hr: econ.turnsPerHour,
          progressing: activelyProgressing,
          ambiguous: session.ambiguous,
          signal_age_min: ckMinNum,
          safe_to_clear: a.checkpoint_safe_to_clear === 1 ? 1 : 0,
          economic_gate: economicGreen,
          net_saved_usd: netSavedUsd,
        };

        if (s.mode === "observe") {
          // Nudge path: throttle re-nudges, then gate on the session being
          // actively progressing (don't pay handshake overhead on one about to
          // idle) + net-positive.
          if (now - st.lastNudgedAt < cooldownMs) {
            logGateStatus({
              ...(commonFields as GateStatusFields),
              decision: "skip-cooldown",
              reason: `nudgedAt=${new Date(st.lastNudgedAt).toISOString()} cooldownMin=${s.cooldownMin}`,
            });
            continue;
          }
          if (!(activelyProgressing && netPositive)) {
            logGateStatus({
              ...(commonFields as GateStatusFields),
              decision: "observe-hold",
              reason: !activelyProgressing ? "idle" : "savings<overhead",
            });
            continue;
          }
          summary.wouldNudge++;
          st.lastNudgedAt = now;
          st.nudgeCount++;
          state.set(a.id, st);
          logGateStatus({
            ...(commonFields as GateStatusFields),
            decision: "would-nudge",
            reason: `count=${st.nudgeCount} safety_fresh=${safetyFresh}`,
          });
        } else {
          // ARMED INJECT (mode "inject"). COVERAGE FIRST: in "all" scope every
          // agent is covered unless the operator unticked it in the Command
          // Center; in legacy "allowlist" scope only listed roles are. Checked
          // before the transcript scan so uncovered agents are skipped cheaply.
          // (The log field keeps its historical name, `allowlisted`.)
          const allowlisted = compactChecked(s, a.role);
          if (!allowlisted) {
            logGateStatus({
              ...(commonFields as GateStatusFields),
              decision: "inject-skip-allowlist",
              reason:
                s.injectScope === "allowlist"
                  ? `scope=allowlist allowlist=${JSON.stringify(s.injectAllowlist)}`
                  : "scope=all excluded-by-operator",
              allowlisted: false,
            });
            continue;
          }
          // T1 CONSENT HANDSHAKE. The armed path no longer silently fires
          // /compact on mere turn-boundary freshness (which the Stop hook
          // satisfies every turn — the agent never actually consented). It now:
          //   FIRE — only on a GENUINE consent (checkpoint_safe_to_clear===1,
          //          set solely by an explicit signal_checkpoint(true) and
          //          unforgeable by the per-turn hook touch) that is still fresh
          //          (within consentFreshMin) AND the agent is idle right now;
          //   ASK  — when occupancy is high + idle + economically worth a turn
          //          and no fire-eligible consent exists, type askMessage to
          //          request that consent (throttled by cooldown).
          // Never act on an ambiguous shared-repo session.
          //
          // handoff_ok is STILL computed + logged for visibility but is NOT a
          // gate: /compact is soft-recoverable (it summarizes in place; the idle
          // gate prevents mid-tool-call interruption), so the ask ENCOURAGES a
          // handoff update without hard-gating on it. handoff_ok stays the
          // stronger gate reserved for the future destructive /clear path.
          let ag: Awaited<ReturnType<typeof armGate>>;
          try {
            setStep(`${a.role}:arm-gate`);
            ag = await armGate(session.file, a.checkpoint_ts);
            countRead();
          } catch (e: any) {
            countRead(e);
            // Idle state unknown: no ask, no fire, no state change this tick.
            logGateStatus({
              ...(commonFields as GateStatusFields),
              decision: "inject-skip-gate-error",
              reason: e?.message ?? String(e),
              allowlisted: true,
            });
            continue;
          }
          // Consent and clock as they are after the read (see reloadAgent).
          now = Date.now();
          {
            const fresh = reloadAgent(a.id);
            const changed = !fresh
              ? "agent gone"
              : fresh.manual_action === "compact" || fresh.manual_action === "clear"
                ? "manual click (manual pass owns it)"
                : changedDuringRead(a, fresh);
            if (changed) {
              logGateStatus({
                ...(commonFields as GateStatusFields),
                decision: "inject-skip-changed",
                reason: `${changed} changed during the transcript read`,
                allowlisted: true,
              });
              continue;
            }
            a = fresh!;
          }
          const handoffOk = !!a.checkpoint_handoff_path && verifyHandoff(a.checkpoint_handoff_path).ok;
          const consentFreshMs = s.consentFreshMin * 60 * 1000;
          const consentAgeMs =
            a.checkpoint_consent_ts != null ? now - a.checkpoint_consent_ts : null;
          const consentFresh =
            a.checkpoint_safe_to_clear === 1 &&
            consentAgeMs !== null &&
            consentAgeMs < consentFreshMs;

          const action = decideCompactAction({
            idle: ag.idle,
            ambiguous: session.ambiguous,
            safeToClear: a.checkpoint_safe_to_clear === 1,
            consentAgeMs,
            consentFreshMs,
            economicGreen,
            msSinceLastAsk: st.lastAskedAt > 0 ? now - st.lastAskedAt : null,
            askCooldownMs: cooldownMs,
            fireQuiet: inFireQuiet(st.lastFiredAt ?? 0, now),
          });

          const candidate: NudgeCandidate = {
            id: a.id,
            role: a.role,
            tty: a.tty || "",
            terminal_app: a.terminal_app,
            pane_id: a.pane_id,
            pid: a.pid,
          };
          const injectFields: Partial<GateStatusFields> = {
            allowlisted: true,
            idle: ag.idle,
            fresh_consent: consentFresh,
            handoff_ok: handoffOk,
            signal_age_turns: ag.turnsSinceSignal,
          };

          if (action.kind === "skip") {
            logGateStatus({
              ...(commonFields as GateStatusFields),
              ...injectFields,
              decision: "inject-skip-safety",
              reason: `${action.reason} (${ag.detail})`,
            });
            continue;
          }

          if (action.kind === "ask") {
            // Asking is NOT the irreversible action — do NOT latch oneShot here.
            const result = await injectKeystrokeAsync(candidate, s.askMessage);
            st.lastAskedAt = now;
            state.set(a.id, st);
            logGateStatus({
              ...(commonFields as GateStatusFields),
              ...injectFields,
              decision: "inject-ask-consent",
              reason: `asked for consent result=${result}`,
            });
            continue;
          }

          // action.kind === "fire" — a genuine, fresh consent + idle now.
          // LATCH FIRST: persist enabled=false BEFORE the irreversible /compact.
          // If the process crashes between inject and latch it must NOT re-fire
          // on restart, so the latch lands first. A failed inject is recoverable
          // (re-enable manually); a double-/compact is not.
          //
          // LATCH FAILURE GUARD: writeContextWatcherSettings can throw on a full
          // disk / permission error. If the latch fails we MUST NOT proceed —
          // skip this agent and log loudly.
          if (s.oneShot) {
            // The latch turns the watcher off for good, so only set it when
            // the keystroke can start now. Otherwise a busy terminal (another
            // job's keystroke still running) or a full osascript slot would
            // burn the one shot without typing anything. Nothing can take the
            // slot between this check and the call below: there is no await
            // in between.
            if (
              (candidate.terminal_app || "").toLowerCase() === "iterm2" &&
              !osaCanStart(`tty:${candidate.tty}`)
            ) {
              logGateStatus({
                ...(commonFields as GateStatusFields),
                ...injectFields,
                decision: "inject-skip-busy",
                reason: "osascript busy for this terminal; one-shot kept, retry next tick",
              });
              continue;
            }
            try {
              writeContextWatcherSettings({ enabled: false });
              logLine(`ONE-SHOT LATCH set (enabled=false) before firing ${a.role}`);
            } catch (e: any) {
              logGateStatus({
                ...(commonFields as GateStatusFields),
                ...injectFields,
                decision: "inject-LATCH-FAILED",
                reason: e?.message ?? String(e),
              });
              continue;
            }
          }
          const result = await injectKeystrokeAsync(candidate, s.message);
          // CONSUME the consent only on a SUCCESSFUL inject: one yes → one
          // compact. Post-/compact the flag would otherwise still read 1 and
          // re-fire next tick (non-oneShot); this also stops a stale yes firing
          // after restart. Gated on "ok" so a failed keystroke (skip/fail)
          // preserves the consent for a legitimate retry instead of silently
          // burning it (oneShot's latch masks this today, but non-oneShot
          // would otherwise drop the compact entirely).
          if (result === "ok" || result === "unknown") consumeConsent(a.id);
          st.lastFiredAt = firedAtAfter(result, now, st.lastFiredAt ?? 0);
          summary.injected++;
          st.lastNudgedAt = now;
          st.nudgeCount++;
          state.set(a.id, st);
          logGateStatus({
            ...(commonFields as GateStatusFields),
            ...injectFields,
            decision: "inject-ARMED-FIRE",
            reason: `action=${JSON.stringify(s.message)} result=${result} consumed=consent`,
          });
          if (s.oneShot) break;
        }
      }
      return summary;
    } finally {
      if (watcherHealth.stalled) {
        logLine(`tick-recovered after ${Math.round((performance.now() - tickStartedAt) / 1000)}s`);
      }
      if (readsOk > 0) {
        if (readsFailing) logLine("reads-recovered: transcript reads succeed again");
        failingTicks = 0;
        readsFailing = false;
      } else if (readLimitHits > 0) {
        failingTicks++;
        if (failingTicks >= READS_FAILING_TICKS && !readsFailing) {
          readsFailing = true;
          logLine(
            `reads-failing: ${failingTicks} ticks in a row where every transcript read hit its ` +
              `time limit. Auto-compact checks are not running.`
          );
          notifyStall(
            "Auto-compact checks are failing: transcript reads time out. Restart the Command Center: claudelink ui --stop, then claudelink ui."
          );
        }
      }
      tickInProgress = false;
      watcherHealth = {
        tickInFlightSince: null,
        step: null,
        stalled: false,
        stallLimitMs,
        readsFailing: false,
      };
    }
  };

  const reschedule = (): void => {
    const s = readContextWatcherSettings();
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (!s.enabled) {
      logLine("reschedule: disabled");
      return;
    }
    timer = setInterval(() => {
      tick().catch((e: any) => logLine(`tick-uncaught: ${e?.message ?? String(e)}`));
    }, s.intervalSec * 1000);
    logLine(
      `reschedule: enabled mode=${s.mode} intervalSec=${s.intervalSec} ` +
        `occupancyThreshold=${s.contextOccupancyThreshold} ` +
        `dollarPerTurn(legacy)=${s.dollarPerTurnThreshold} ` +
        `cooldownMin=${s.cooldownMin}`
    );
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
        /* ignore */
      }
      db = null;
    }
    if (writeDb) {
      try {
        writeDb.close();
      } catch {
        /* ignore */
      }
      writeDb = null;
    }
  };

  reschedule();
  return { reschedule, stop, tickNow: tick };
}
