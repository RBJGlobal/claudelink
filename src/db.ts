import Database from "better-sqlite3";
import path from "path";
import os from "os";
import fs from "fs";
import crypto from "crypto";
import { isAgentAlive, registeredBeforeBoot } from "./liveness.js";
export { registeredBeforeBoot };

export interface Agent {
  id: string;
  role: string;
  description: string | null;
  registered_at: string;
  last_seen: string;
  pid: number;
  alive: boolean;
  tty: string | null;
  terminal_app: string | null;
  pane_id: string | null;
  last_seen_active_ts: number | null;
  autonomous_reply: number;
  // v3: captured from the hook payload (session_id / transcript_path), so a
  // registered agent can be mapped to its EXACT Claude Code session transcript
  // — resolving per-agent attribution even when several agents share one repo
  // dir. NULL until the agent's hook fires at least once (hooks must be installed).
  session_id: string | null;
  transcript_path: string | null;
  // v4: agent-consented checkpoint signal (the SAFETY gate for auto-compact).
  // The agent calls signal_checkpoint when it's at a real safe boundary; we
  // store the moment + whether a full clear is safe + a pointer to its handoff.
  // Instantaneous, not standing — freshness is judged from checkpoint_ts.
  checkpoint_ts: number | null;
  checkpoint_safe_to_clear: number;
  checkpoint_handoff_path: string | null;
  checkpoint_note: string | null;
  // Stamped only when safe_to_clear flips true (the T1 /compact consent anchor);
  // immune to the per-turn hook touch. Null once consumed-by-fire or declined.
  checkpoint_consent_ts: number | null;
}

export interface RegisterOptions {
  tty: string | null;
  terminalApp: string | null;
  paneId: string | null;
  autonomousReply: boolean;
}

export interface SendOptions {
  expectsReply?: boolean;
  parentMessageId?: number | null;
}

export interface Message {
  id: number;
  from_role: string;
  from_agent: string;
  to_agent: string | null;
  content: string;
  priority: string;
  created_at: string;
  parent_id: number | null;
  expects_reply: number;
}

export interface BulletinEntry {
  id: number;
  from_role: string;
  from_agent: string;
  content: string;
  created_at: string;
}

const NEXUS_DIR = path.join(os.homedir(), ".claudelink");
// Production path. Tests set CLAUDELINK_DB_PATH so they don't share the
// live fleet's DB. The constructor reads the env var at the time it runs,
// so a test setting `process.env.CLAUDELINK_DB_PATH` before `new NexusDB()`
// gets its own isolated DB file.
const DB_PATH = path.join(NEXUS_DIR, "nexus.db");
function effectiveDbPath(): string {
  return process.env.CLAUDELINK_DB_PATH || DB_PATH;
}

export class NexusDB {
  private db: Database.Database;

  constructor() {
    const dbPath = effectiveDbPath();
    const dir = path.dirname(dbPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    try {
      this.db = new Database(dbPath);
    } catch (err) {
      const hint = explainSqliteLoadError(err);
      if (hint) throw new Error(hint);
      throw err;
    }
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("busy_timeout = 5000");

    this.migrate();
  }

  private migrate(): void {
    // v1 — initial schema. Idempotent CREATEs so fresh installs land here.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY,
        role TEXT NOT NULL,
        description TEXT,
        registered_at TEXT DEFAULT (datetime('now')),
        last_seen TEXT DEFAULT (datetime('now')),
        pid INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        from_agent TEXT NOT NULL,
        to_agent TEXT,
        content TEXT NOT NULL,
        priority TEXT DEFAULT 'normal',
        read INTEGER DEFAULT 0,
        created_at TEXT DEFAULT (datetime('now')),
        FOREIGN KEY (from_agent) REFERENCES agents(id)
      );

      CREATE TABLE IF NOT EXISTS bulletin (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        from_agent TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at TEXT DEFAULT (datetime('now')),
        FOREIGN KEY (from_agent) REFERENCES agents(id)
      );

      CREATE INDEX IF NOT EXISTS idx_messages_to_agent ON messages(to_agent);
      CREATE INDEX IF NOT EXISTS idx_messages_read ON messages(read);
      CREATE INDEX IF NOT EXISTS idx_agents_role ON agents(role);
    `);

    const userVersion = this.db.pragma("user_version", { simple: true }) as number;

    // v2 — autonomous-reply scaffolding + Path B prep.
    // Rollback (SQLite 3.35+ supports DROP COLUMN; better-sqlite3 v12 ships it):
    //   DROP INDEX IF EXISTS idx_messages_parent;
    //   DROP INDEX IF EXISTS idx_agents_tty;
    //   ALTER TABLE messages DROP COLUMN expects_reply;
    //   ALTER TABLE messages DROP COLUMN parent_id;
    //   ALTER TABLE agents   DROP COLUMN autonomous_reply;
    //   ALTER TABLE agents   DROP COLUMN last_seen_active_ts;
    //   ALTER TABLE agents   DROP COLUMN pane_id;
    //   ALTER TABLE agents   DROP COLUMN terminal_app;
    //   ALTER TABLE agents   DROP COLUMN tty;
    //   PRAGMA user_version = 1;
    if (userVersion < 2) {
      // Wrap the entire v2 step in one transaction so a mid-migration
      // failure (OOM, disk full, kill -9) rolls back cleanly. Otherwise
      // a half-applied migration is unrecoverable: ALTER TABLE ADD COLUMN
      // has no IF NOT EXISTS form, so a re-run would fail on the columns
      // that did land.
      const applyV2 = this.db.transaction(() => {
        this.db.exec(`
          ALTER TABLE agents   ADD COLUMN tty TEXT;
          ALTER TABLE agents   ADD COLUMN terminal_app TEXT;
          ALTER TABLE agents   ADD COLUMN pane_id TEXT;
          ALTER TABLE agents   ADD COLUMN last_seen_active_ts INTEGER;
          ALTER TABLE agents   ADD COLUMN autonomous_reply INTEGER NOT NULL DEFAULT 1;
          ALTER TABLE messages ADD COLUMN parent_id INTEGER;
          ALTER TABLE messages ADD COLUMN expects_reply INTEGER NOT NULL DEFAULT 1;
          CREATE INDEX IF NOT EXISTS idx_agents_tty ON agents(tty);
          CREATE INDEX IF NOT EXISTS idx_messages_parent ON messages(parent_id);
          PRAGMA user_version = 2;
        `);
      });
      applyV2();
    }

    // v3 — session identity for exact agent->transcript mapping. Additive,
    // nullable; populated from the hook payload (session_id / transcript_path).
    // Rollback:
    //   ALTER TABLE agents DROP COLUMN transcript_path;
    //   ALTER TABLE agents DROP COLUMN session_id;
    //   PRAGMA user_version = 2;
    if (userVersion < 3) {
      const applyV3 = this.db.transaction(() => {
        this.db.exec(`
          ALTER TABLE agents ADD COLUMN session_id TEXT;
          ALTER TABLE agents ADD COLUMN transcript_path TEXT;
          PRAGMA user_version = 3;
        `);
      });
      applyV3();
    }

    // v4 — agent-consented checkpoint signal (auto-compact safety gate).
    // Additive, nullable. Rollback:
    //   ALTER TABLE agents DROP COLUMN checkpoint_note;
    //   ALTER TABLE agents DROP COLUMN checkpoint_handoff_path;
    //   ALTER TABLE agents DROP COLUMN checkpoint_safe_to_clear;
    //   ALTER TABLE agents DROP COLUMN checkpoint_ts;
    //   PRAGMA user_version = 3;
    if (userVersion < 4) {
      const applyV4 = this.db.transaction(() => {
        this.db.exec(`
          ALTER TABLE agents ADD COLUMN checkpoint_ts INTEGER;
          ALTER TABLE agents ADD COLUMN checkpoint_safe_to_clear INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE agents ADD COLUMN checkpoint_handoff_path TEXT;
          ALTER TABLE agents ADD COLUMN checkpoint_note TEXT;
          PRAGMA user_version = 4;
        `);
      });
      applyV4();
    }

    // v5 — consent timestamp for the T1 /compact handshake. checkpoint_ts is
    // bumped every turn by the Stop hook (the recency channel), so it can't tell
    // us how old a safe_to_clear=true CONSENT is. checkpoint_consent_ts is
    // stamped ONLY when an explicit signal_checkpoint(safe_to_clear=true) lands,
    // giving the watcher a durable, hook-immune freshness anchor for firing.
    // Additive, nullable. Rollback:
    //   ALTER TABLE agents DROP COLUMN checkpoint_consent_ts;
    //   PRAGMA user_version = 4;
    if (userVersion < 5) {
      const applyV5 = this.db.transaction(() => {
        this.db.exec(`
          ALTER TABLE agents ADD COLUMN checkpoint_consent_ts INTEGER;
          PRAGMA user_version = 5;
        `);
      });
      applyV5();
    }

    // v6 — pending manual-override trigger for the Command Center's per-terminal
    // Compact / Clear buttons. manual_action holds "compact" | "clear" while a
    // founder-initiated handshake is in flight (the watcher asks for consent,
    // then fires that action and clears the column). manual_action_ts anchors
    // the request so consent only counts if it POSTDATES the click, and so a
    // forgotten request can expire. Additive, nullable. Rollback:
    //   ALTER TABLE agents DROP COLUMN manual_action_ts;
    //   ALTER TABLE agents DROP COLUMN manual_action;
    //   PRAGMA user_version = 5;
    if (userVersion < 6) {
      const applyV6 = this.db.transaction(() => {
        this.db.exec(`
          ALTER TABLE agents ADD COLUMN manual_action TEXT;
          ALTER TABLE agents ADD COLUMN manual_action_ts INTEGER;
          PRAGMA user_version = 6;
        `);
      });
      applyV6();
    }

    // Last registration settings per role. An agents row is removed when its
    // process dies, so after a restart nothing else remembers that a role
    // registered with autonomousReply=false; a seat that then re-registers
    // without the option would start auto-replying. Idempotent and outside the
    // user_version chain on purpose: older servers sharing this file ignore it.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS role_settings (
        role TEXT PRIMARY KEY,
        description TEXT,
        autonomous_reply INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT DEFAULT (datetime('now'))
      );
    `);

    // When the agent itself last called signal_checkpoint. checkpoint_ts is
    // also refreshed by the Stop hook at every turn end, so it cannot tell
    // "the agent confirmed" from "a turn ended". Added outside the
    // user_version chain like role_settings: older servers sharing this file
    // never write it, and their terminals simply never read as confirmed.
    const cols = this.db.prepare(`PRAGMA table_info(agents)`).all() as { name: string }[];
    if (!cols.some((c) => c.name === "checkpoint_signal_ts")) {
      try {
        this.db.exec(`ALTER TABLE agents ADD COLUMN checkpoint_signal_ts INTEGER`);
      } catch {
        // another server added it between the check and the ALTER
      }
    }
  }

  getRoleSettings(role: string): { description: string | null; autonomousReply: boolean } | null {
    const row = this.db
      .prepare(`SELECT description, autonomous_reply FROM role_settings WHERE role = ?`)
      .get(role) as { description: string | null; autonomous_reply: number } | undefined;
    if (!row) return null;
    return { description: row.description, autonomousReply: row.autonomous_reply === 1 };
  }

  saveRoleSettings(role: string, description: string | null, autonomousReply: boolean): void {
    this.db
      .prepare(
        `INSERT INTO role_settings (role, description, autonomous_reply, updated_at)
         VALUES (?, ?, ?, datetime('now'))
         ON CONFLICT(role) DO UPDATE SET
           description = excluded.description,
           autonomous_reply = excluded.autonomous_reply,
           updated_at = excluded.updated_at`
      )
      .run(role, description, autonomousReply ? 1 : 0);
  }

  // Queue a founder-initiated manual /compact or /clear for an agent (set by the
  // Command Center). The watcher picks it up on its next tick, runs the consent
  // handshake, and clears it on fire/expiry. Stamps the request time so a stale
  // pre-existing consent can't short-circuit the prompt. Returns false if no
  // such agent.
  setManualAction(agentId: string, action: "compact" | "clear"): boolean {
    const r = this.db
      .prepare(
        `UPDATE agents SET manual_action = ?, manual_action_ts = ? WHERE id = ?`
      )
      .run(action, Date.now(), agentId);
    return r.changes > 0;
  }

  // Clear a pending manual trigger (the watcher calls this after firing or
  // expiring it; also used to cancel from the UI).
  clearManualAction(agentId: string): boolean {
    const r = this.db
      .prepare(
        `UPDATE agents SET manual_action = NULL, manual_action_ts = NULL WHERE id = ?`
      )
      .run(agentId);
    return r.changes > 0;
  }

  // Unread messages handed to the new id by the most recent registerAgent
  // call. The register tool reports it so a restarted seat knows mail followed it.
  lastRegisterCarriedOver = 0;

  registerAgent(
    role: string,
    description: string | null,
    pid: number,
    opts: RegisterOptions
  ): string {
    // Dead rows that held this role are this agent's predecessors (the same
    // seat before a restart or a resume). Note them before the prune so their
    // unread mail can be handed to the new id below; without this, mail sent
    // to the old id is never delivered, because read_inbox matches on id.
    this.lastRegisterCarriedOver = 0;
    const predecessors = (
      this.db.prepare(`SELECT id, pid, last_seen, registered_at FROM agents WHERE role = ?`).all(role) as {
        id: string;
        pid: number;
        last_seen: string | null;
        registered_at: string | null;
      }[]
    )
      // This process's own row is alive and so never a predecessor, unless it
      // dates from before the last boot and merely shares the pid number.
      .filter((a) => !isAgentAlive(a))
      .map((a) => a.id);

    this.pruneDeadAgents(predecessors);

    // Enforce one-live-agent-per-TTY. If a tty is provided and another row
    // already holds it, the holder is either:
    //   (a) live  → hard fail with a clear message (the user has two Claude
    //       Code sessions in the same terminal pane, which is the footgun
    //       this guard exists to catch)
    //   (b) dead  → defensive cleanup (pruneDeadAgents already runs above so
    //       this is unreachable in normal flow, but we don't want to rely on
    //       liveness probe edge cases)
    if (opts.tty) {
      const existing = this.db
        .prepare(`SELECT id, role, pid, last_seen, registered_at FROM agents WHERE tty = ?`)
        .get(opts.tty) as
        | { id: string; role: string; pid: number; last_seen: string | null; registered_at: string | null }
        | undefined;
      if (existing) {
        if (isAgentAlive(existing)) {
          // SAME live process re-registering on its own TTY → this is the one
          // agent that owns this terminal changing/refreshing its role, NOT two
          // sessions fighting over a pane. Update in place and keep the same id
          // so the agent's inbox + checkpoint history survive the rename. This
          // is the in-session role-change path (no deregister tool needed); the
          // throw below still fires for a genuinely DIFFERENT live pid.
          if (existing.pid === pid) {
            this.db
              .prepare(
                `UPDATE agents
                    SET role = ?, description = ?, terminal_app = ?,
                        pane_id = ?, autonomous_reply = ?
                  WHERE id = ?`
              )
              .run(
                role,
                description,
                opts.terminalApp,
                opts.paneId,
                opts.autonomousReply ? 1 : 0,
                existing.id
              );
            this.inheritFrom(predecessors.filter((p) => p !== existing.id), existing.id);
            return existing.id;
          }
          throw new Error(
            `TTY ${opts.tty} is already registered to agent "${existing.role}" (pid ${existing.pid}). ` +
              `Deregister that agent first or open a new terminal.`
          );
        }
        // A predecessor on this tty is removed further down, after its
        // unread mail has moved to the new id.
        if (!predecessors.includes(existing.id)) {
          // A dead row of ANOTHER role holds this tty (terminals get new tty
          // numbers after a restart). Release the tty and leave the row: it may
          // hold unread mail for its own role, which that role inherits when
          // it registers. A row with no mail waiting goes at the next prune.
          this.db.prepare(`UPDATE agents SET tty = NULL WHERE id = ?`).run(existing.id);
        }
      }
    }

    const id = crypto.randomUUID();

    this.db
      .prepare(
        `INSERT INTO agents (id, role, description, pid, tty, terminal_app, pane_id, autonomous_reply)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        role,
        description,
        pid,
        opts.tty,
        opts.terminalApp,
        opts.paneId,
        opts.autonomousReply ? 1 : 0
      );

    this.inheritFrom(predecessors, id);

    return id;
  }

  // Hands the unread mail of dead predecessor rows to `id`, then removes them.
  private inheritFrom(predecessors: string[], id: string): void {
    if (predecessors.length === 0) return;
    const ph = predecessors.map(() => "?").join(",");
    const inherit = this.db.transaction(() => {
      // Unread mail addressed to the old id, and unread mail the old id
      // sent that its recipients have not seen yet, both carry over.
      const moved = this.db
        .prepare(`UPDATE messages SET to_agent = ? WHERE read = 0 AND to_agent IN (${ph})`)
        .run(id, ...predecessors);
      this.lastRegisterCarriedOver = moved.changes;
      this.db
        .prepare(`UPDATE messages SET from_agent = ? WHERE read = 0 AND from_agent IN (${ph})`)
        .run(id, ...predecessors);
      this.db.prepare(`DELETE FROM messages WHERE from_agent IN (${ph})`).run(...predecessors);
      this.db.prepare(`DELETE FROM bulletin WHERE from_agent IN (${ph})`).run(...predecessors);
      this.db.prepare(`DELETE FROM agents WHERE id IN (${ph})`).run(...predecessors);
    });
    inherit();
  }

  getAgentByTty(tty: string): Agent | null {
    const row = this.db
      .prepare(`SELECT * FROM agents WHERE tty = ?`)
      .get(tty) as Omit<Agent, "alive"> | undefined;
    if (!row) return null;
    return { ...row, alive: isAgentAlive(row) };
  }

  heartbeat(agentId: string): void {
    this.db
      .prepare(`UPDATE agents SET last_seen = datetime('now') WHERE id = ?`)
      .run(agentId);
  }

  // Stamp the moment the Stop hook fired for this agent's terminal. Used by
  // Path B's idle-detection: a UI watcher that sees a registered agent whose
  // last_seen_active_ts is older than X minutes can fall back to terminal
  // injection rather than trusting the in-flight Stop hook to handle a new
  // message.
  updateLastSeenActive(agentId: string): void {
    this.db
      .prepare(`UPDATE agents SET last_seen_active_ts = ? WHERE id = ?`)
      .run(Date.now(), agentId);
  }

  // Walk the parent_id chain backwards from a message and return the chain
  // length (1 = root, no parent). Used by the Stop hook's chain cap to break
  // A→B→A→B... ping-pong loops at a configurable hop limit.
  // Cycle-safe via a seen-set; in practice messages.parent_id should form a
  // strict DAG since each new message gets a fresh autoincrement id, but we
  // don't trust the schema to be free of operator error.
  getChainLength(messageId: number): number {
    let length = 1;
    let current: number | null = messageId;
    const seen = new Set<number>();
    while (current !== null) {
      if (seen.has(current)) break;
      seen.add(current);
      const row = this.db
        .prepare(`SELECT parent_id FROM messages WHERE id = ?`)
        .get(current) as { parent_id: number | null } | undefined;
      if (!row || row.parent_id === null) break;
      current = row.parent_id;
      length++;
    }
    return length;
  }

  getAgents(): Agent[] {
    this.pruneDeadAgents();

    const rows = this.db
      .prepare(`SELECT * FROM agents ORDER BY registered_at DESC`)
      .all() as Omit<Agent, "alive">[];

    return rows.map((row) => ({
      ...row,
      alive: isAgentAlive(row),
    }));
  }

  // Returns the recipients the message fanned out to (role intentionally allows
  // duplicates — see role-collision.ts). The caller uses the list to surface the
  // fan-out to the sender; the count is `.length`.
  sendMessage(
    fromId: string,
    toRole: string,
    content: string,
    priority: string = "normal",
    opts: SendOptions = {}
  ): { id: string; role: string; description: string | null }[] {
    const targets = this.db
      .prepare(`SELECT id, role, description FROM agents WHERE role = ?`)
      .all(toRole) as { id: string; role: string; description: string | null }[];

    if (targets.length === 0) {
      throw new Error(
        `No agent found with role "${toRole}". Use get_agents to see available agents.`
      );
    }

    const expectsReply = opts.expectsReply !== false ? 1 : 0;
    const parentId = opts.parentMessageId ?? null;

    const insert = this.db.prepare(
      `INSERT INTO messages (from_agent, to_agent, content, priority, expects_reply, parent_id)
       VALUES (?, ?, ?, ?, ?, ?)`
    );

    const sendAll = this.db.transaction(() => {
      for (const target of targets) {
        insert.run(fromId, target.id, content, priority, expectsReply, parentId);
      }
    });

    sendAll();
    return targets;
  }

  // A broadcast is fanned out into one row per recipient. A single shared
  // to_agent=NULL row has one `read` flag, so the first agent to read it
  // marked it read for everyone else and the rest never saw it.
  broadcastMessage(fromId: string, content: string, opts: SendOptions = {}): void {
    const expectsReply = opts.expectsReply !== false ? 1 : 0;
    const parentId = opts.parentMessageId ?? null;
    const insert = this.db.prepare(
      `INSERT INTO messages (from_agent, to_agent, content, priority, expects_reply, parent_id)
       VALUES (?, ?, ?, 'normal', ?, ?)`
    );
    const fanOut = this.db.transaction(() => {
      const targets = this.db
        .prepare(`SELECT id FROM agents WHERE id != ?`)
        .all(fromId) as Array<{ id: string }>;
      for (const t of targets) insert.run(fromId, t.id, content, expectsReply, parentId);
    });
    fanOut();
  }

  // Read-only inbox inspection. Returns unread messages addressed to this
  // agent WITHOUT marking them read. Used by the Stop hook to count and
  // filter eligible messages for the auto-fire decision. The actual mark-
  // read happens later when Claude calls the read_inbox MCP tool from the
  // continuation — that path has Claude's agency, so its safety layer
  // accepts the tool result; injecting message contents directly into the
  // continuation reason would be flagged as prompt injection.
  peekInbox(agentId: string): Message[] {
    return this.db
      .prepare(
        `SELECT id, from_agent, to_agent, content, priority, created_at,
                parent_id, expects_reply,
                (SELECT role FROM agents WHERE id = messages.from_agent) AS from_role
         FROM messages
         WHERE (to_agent = ? OR to_agent IS NULL)
           AND from_agent != ?
           AND read = 0
         ORDER BY created_at ASC`
      )
      .all(agentId, agentId) as Message[];
  }

  readInbox(agentId: string): Message[] {
    // Atomic claim: UPDATE...RETURNING marks rows read AND returns them in
    // one statement, removing the SELECT-then-UPDATE snapshot-staleness
    // window. from_role is resolved via correlated subquery in RETURNING
    // (SQLite 3.35+ supports expressions in RETURNING). RETURNING does not
    // guarantee order, so we sort in JS afterwards.
    const rows = this.db
      .prepare(
        `UPDATE messages SET read = 1
         WHERE (to_agent = ? OR to_agent IS NULL)
           AND from_agent != ?
           AND read = 0
         RETURNING id,
                   from_agent,
                   to_agent,
                   content,
                   priority,
                   created_at,
                   parent_id,
                   expects_reply,
                   (SELECT role FROM agents WHERE id = messages.from_agent) AS from_role`
      )
      .all(agentId, agentId) as Message[];

    rows.sort((a, b) => a.created_at.localeCompare(b.created_at));
    return rows;
  }

  postBulletin(fromId: string, content: string): void {
    this.db
      .prepare(`INSERT INTO bulletin (from_agent, content) VALUES (?, ?)`)
      .run(fromId, content);
  }

  getBulletin(limit: number = 10): BulletinEntry[] {
    return this.db
      .prepare(
        `SELECT b.id, b.from_agent, b.content, b.created_at,
                a.role as from_role
         FROM bulletin b
         LEFT JOIN agents a ON b.from_agent = a.id
         ORDER BY b.created_at DESC
         LIMIT ?`
      )
      .all(limit) as BulletinEntry[];
  }

  setAutonomousReply(agentId: string, enabled: boolean): boolean {
    const r = this.db
      .prepare(`UPDATE agents SET autonomous_reply = ? WHERE id = ?`)
      .run(enabled ? 1 : 0, agentId);
    return r.changes > 0;
  }

  // Record an agent-consented checkpoint signal (the auto-compact SAFETY gate).
  // Always stamps a fresh timestamp — the signal is instantaneous, and the
  // economic side judges freshness from checkpoint_ts. Returns false if no such
  // agent.
  setCheckpoint(
    agentId: string,
    opts: { safeToClear: boolean; handoffPath: string | null; note: string | null }
  ): boolean {
    const nowTs = Date.now();
    // Stamp the consent anchor ONLY on an affirmative safe_to_clear; a "no"
    // (or a re-signal that flips it false) clears it so a stale yes can't linger
    // and later satisfy the /compact freshness gate.
    const consentTs = opts.safeToClear ? nowTs : null;
    const r = this.db
      .prepare(
        `UPDATE agents
            SET checkpoint_ts = ?,
                checkpoint_signal_ts = ?,
                checkpoint_safe_to_clear = ?,
                checkpoint_handoff_path = ?,
                checkpoint_note = ?,
                checkpoint_consent_ts = ?
          WHERE id = ?`
      )
      .run(nowTs, nowTs, opts.safeToClear ? 1 : 0, opts.handoffPath ?? null, opts.note ?? null, consentTs, agentId);
    return r.changes > 0;
  }

  // Consume an agent's standing /compact consent after the watcher has fired
  // (or whenever it must be invalidated). Resets safe_to_clear→0 and clears the
  // consent anchor so ONE yes maps to exactly ONE compact — the consent can't
  // re-fire on the next tick (post-/compact the flag would otherwise still read
  // 1), nor after a watcher restart. Returns false if no such agent.
  consumeCheckpointConsent(agentId: string): boolean {
    const r = this.db
      .prepare(
        `UPDATE agents SET checkpoint_safe_to_clear = 0, checkpoint_consent_ts = NULL WHERE id = ?`
      )
      .run(agentId);
    return r.changes > 0;
  }

  // Two-tier signal: refresh ONLY checkpoint_ts (the recency channel) without
  // touching the consent-strength fields (safe_to_clear / handoff_path / note).
  // Wired into the Stop hook so the watcher sees a fresh per-turn signal at
  // every natural turn boundary — without the agent having to remember to call
  // signal_checkpoint manually. The Stop-hook freshness gates the lossless
  // /compact path; the explicit signal_checkpoint(safe_to_clear=true) stays as
  // the stronger consent for the future destructive /clear path.
  touchCheckpoint(agentId: string): boolean {
    const r = this.db
      .prepare(`UPDATE agents SET checkpoint_ts = ? WHERE id = ?`)
      .run(Date.now(), agentId);
    return r.changes > 0;
  }

  // Stamp the agent's Claude Code session identity, captured from a hook
  // payload. Idempotent: only writes when a value actually changes, so the
  // common case (same session firing the hook repeatedly) is a cheap no-op.
  setAgentSession(
    agentId: string,
    sessionId: string | null,
    transcriptPath: string | null
  ): boolean {
    const row = this.db
      .prepare(`SELECT session_id, transcript_path FROM agents WHERE id = ?`)
      .get(agentId) as { session_id: string | null; transcript_path: string | null } | undefined;
    if (!row) return false;
    if (row.session_id === (sessionId ?? null) && row.transcript_path === (transcriptPath ?? null)) {
      return false; // unchanged — skip the write
    }
    const r = this.db
      .prepare(`UPDATE agents SET session_id = ?, transcript_path = ? WHERE id = ?`)
      .run(sessionId ?? null, transcriptPath ?? null, agentId);
    return r.changes > 0;
  }

  // `keep`: dead ids the caller will deal with itself (registerAgent's
  // predecessors). A dead agent with unread mail waiting is also kept, so the
  // mail is still there when the same role registers again: after a restart
  // every agent is dead at once, and the first one to register would
  // otherwise strand the unread inbox of all the others. Such rows go when a
  // successor registers, or with "Heal orphans" in the Command Center.
  pruneDeadAgents(keep: string[] = []): void {
    const agents = this.db
      .prepare(`SELECT id, pid, last_seen, registered_at FROM agents`)
      .all() as { id: string; pid: number; last_seen: string | null; registered_at: string | null }[];

    const hasUnread = this.db.prepare(
      `SELECT 1 FROM messages WHERE to_agent = ? AND read = 0 LIMIT 1`
    );
    const deadIds = agents
      .filter((a) => !isAgentAlive(a))
      .map((a) => a.id)
      .filter((id) => !keep.includes(id) && hasUnread.get(id) === undefined);

    if (deadIds.length === 0) return;

    // messages.from_agent and bulletin.from_agent FK -> agents(id) without
    // ON DELETE CASCADE. better-sqlite3 v12 enables foreign_keys by default,
    // so we must clear dependent rows before the agent rows, atomically.
    const placeholders = deadIds.map(() => "?").join(",");
    const deleteMessages = this.db.prepare(
      `DELETE FROM messages WHERE from_agent IN (${placeholders})`
    );
    const deleteBulletin = this.db.prepare(
      `DELETE FROM bulletin WHERE from_agent IN (${placeholders})`
    );
    const deleteAgents = this.db.prepare(
      `DELETE FROM agents WHERE id IN (${placeholders})`
    );

    const prune = this.db.transaction(() => {
      deleteMessages.run(...deadIds);
      deleteBulletin.run(...deadIds);
      deleteAgents.run(...deadIds);
    });
    prune();
  }

  close(): void {
    this.db.close();
  }
}


// The SQLite driver ships a native addon that is fetched or compiled by an
// install script. npm 11.19+ blocks dependency install scripts by default, so
// a plain `npm install -g claudelink` can complete "successfully" with no
// addon, and the server then dies on the first `new Database()` with an
// opaque "Could not locate the bindings file". The same class of failure hits
// after switching Node versions (ABI mismatch). Turn both into an actionable
// message, because the MCP client only surfaces stderr in a log the user has
// to go looking for.
export function explainSqliteLoadError(err: unknown): string | null {
  const msg = err instanceof Error ? err.message : String(err);
  const code = (err as { code?: string } | null)?.code;
  const missing = /Could not locate the bindings file/i.test(msg);
  const abi =
    code === "ERR_DLOPEN_FAILED" ||
    /NODE_MODULE_VERSION|compiled against a different Node\.js version/i.test(msg);
  if (!missing && !abi) return null;
  const why = missing
    ? "ClaudeLink's SQLite driver (better-sqlite3) was installed without its native addon. npm 12 (and npm 11.19 or later in some setups) skips dependency install scripts unless you allow them."
    : "ClaudeLink's SQLite driver (better-sqlite3) was built for a different Node.js version than the one running now.";
  return (
    `${why}\n` +
    "Fix: reinstall with the driver's build script allowed:\n" +
    "  npm install -g claudelink --allow-scripts=better-sqlite3\n" +
    "Then reconnect the claudelink MCP server in your AI client.\n" +
    `(original error: ${msg})`
  );
}
