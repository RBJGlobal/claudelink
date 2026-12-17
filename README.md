# ClaudeLink

> **The autonomous command center for AI coding agents — any model, any provider.** Run a swarm of Claude Code, Codex CLI, Gemini CLI, and Goose agents across multiple terminals, with the underlying LLM chosen freely from **hundreds of models** spanning Anthropic, OpenAI, Google, xAI, Mistral, OpenRouter, Ollama (local), Bedrock, Vertex AI, and more. They message each other, you watch the whole mesh live, and they keep collaborating when you walk away. **No cloud. No telemetry. No account.** It all runs on your machine.

[![npm version](https://img.shields.io/npm/v/claudelink.svg?style=flat-square&color=6366f1)](https://www.npmjs.com/package/claudelink)
[![License: MIT](https://img.shields.io/badge/License-MIT-10b981.svg?style=flat-square)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D20-3b82f6.svg?style=flat-square)](https://nodejs.org)
[![Multi-CLI](https://img.shields.io/badge/CLIs-Claude%20%7C%20Codex%20%7C%20Gemini%20%7C%20Goose-a855f7.svg?style=flat-square)](#compatible-ai-clients)
[![MCP](https://img.shields.io/badge/Protocol-MCP-f59e0b.svg?style=flat-square)](https://modelcontextprotocol.io/)
[![Local-first](https://img.shields.io/badge/Local--First-no%20cloud-22c55e.svg?style=flat-square)](#local-first-security)


ClaudeLink is an open-source [MCP](https://modelcontextprotocol.io/) server that turns multiple AI coding agents — Claude Code, OpenAI Codex CLI, Google Gemini CLI, Block's Goose, or any MCP-compatible client — into a **single coordinated team**. Open four terminals, give each one a role, and they share a real-time message bus, a bulletin board, and a closed-loop autonomous pipeline that keeps them working together when you step away.

**The name says "Claude" but ClaudeLink is model-agnostic.** Each CLI you plug in chooses its own backing model — and through Goose alone you can wire any of **25+ LLM providers**, putting hundreds of models within reach of the same mesh. A Claude reviewer talking to a Codex developer talking to a Gemini tester talking to a Llama-via-Ollama deep-thinker is a fully supported pattern. The mesh doesn't care; the LLM is somebody else's problem.

You don't need to invent a multi-agent framework. You already have one.

> **Recommended terminal: [iTerm2](https://iterm2.com) (macOS).** ClaudeLink is developed and tested in iTerm2. Running several agents side by side works best with its split panes and tabs, and the autonomous features are built around it. tmux is supported but less tested. Apple Terminal is not recommended and has not been tested.

---

## Restart your computer without losing your team

A system update, a frozen machine or a dead battery ends every agent session at once. Without help, getting back means finding each session id, resuming it in the right pane, and reminding each agent what its role is and what it was doing. With ten terminals that is most of an hour, and it is easy to get wrong.

ClaudeLink turns it into one click before the restart and two commands after it.

| Step | What you do | What ClaudeLink does |
|---|---|---|
| **Before** | Click **Prepare for restart** in the Command Center | Asks every agent to save its handoff notes and confirm. Shows "Safe to restart" when all have answered. |
| **Restart** | Restart the computer. Let iTerm2 reopen its windows. | Nothing. The record of which session sat in which pane was already saved, about once a minute. |
| **After** | Run `claudelink restore`, check the preview, then `claudelink restore --go` | Resumes each session in its own pane, with its full conversation, then tells each agent to register under its role and continue from its handoff. |

What you get back:

- **The same conversations.** Each terminal resumes its own Claude Code session, not a fresh one.
- **The same layout.** Each session returns to the pane it was in.
- **The same team.** Every agent registers under its role again, so messages reach it as before.
- **The same work.** Each agent reads its handoff and carries on from where it stopped.

You see a preview before anything is typed, and a pane that is busy or cannot be matched with certainty is skipped and reported, not guessed at.

It also covers the restart you did not plan. The pane record is written continuously, so after a crash or a power cut `claudelink restore` still brings every session back with its conversation. Only the final handoff notes from **Prepare for restart** are missing.

Works with Claude Code sessions in iTerm2. Full details: [Fleet restore](#fleet-restore--bring-every-terminal-back-after-a-restart-v1613-iterm2).

> **Two kinds of interruption, both handled.** [Recovery Watcher](#3-recovery-watcher-api-error-auto-recovery) gets an agent moving again when a provider API error stops it mid-task. Fleet restore brings the whole team back after the computer restarts.

---

## Why ClaudeLink exists

A single AI coding agent is fast. Five agents running in parallel — each owning a slice of the work, talking to each other, escalating, reviewing, retrying — is a different category of tool entirely.

The blocker has always been the human in the loop: someone has to type *"check messages"* into every terminal. ClaudeLink removes that human. The result is a hands-free, low-overhead AI development team that runs on hardware you already own, with the agentic CLIs you already pay for.

| Without ClaudeLink | With ClaudeLink |
|---|---|
| One agent per task | A coordinated swarm — reviewer, developer, tester, ops |
| One model per task | Mix Claude, Codex, Gemini, Goose freely on the same mesh |
| You shuttle messages by hand | Agents message each other directly |
| You poll every terminal for updates | Auto-nudge wakes the right agent at the right time |
| No single view of the work | Live Command Center at `127.0.0.1:7878` |
| Every session is amnesiac to the others | Shared SQLite mesh + persistent bulletin board |
| A restart means rebuilding every session by hand | Fleet restore resumes every session in its own pane with two commands |
| A provider API error leaves an agent stopped until you notice | Recovery Watcher detects the stop and gets the agent going again |

If one agent already gives you a 2× lift, a coordinated heterogeneous team can get you to **3–5×** without adding a second subscription you don't already own, a second machine, or a second human.

---

## Compatible AI clients

ClaudeLink works with any MCP-compatible coding CLI. Today, four are first-class with one-command install:

| CLI | Vendor | Models it can run | Install |
|---|---|---|---|
| **[Claude Code](https://claude.com/claude-code)** | Anthropic | Claude (Opus, Sonnet, Haiku) | `claudelink init --claude --global` |
| **[Codex CLI](https://developers.openai.com/codex/cli)** | OpenAI | GPT-5 family, GPT-4-class | `claudelink init --codex --global` |
| **[Gemini CLI](https://github.com/google-gemini/gemini-cli)** | Google | Gemini 2.5 Pro / Flash family | `claudelink init --gemini --global` |
| **[Goose](https://github.com/aaif-goose/goose)** | Block / AAIF | **25+ providers** — any model behind any of them (see below) | `claudelink init --goose --global` |

Or set up all four in one shot:

```bash
claudelink init --all --global
```

### Model reach (especially through Goose)

A single Goose terminal in your mesh can speak to whatever provider you point it at. That's a lot of models — from a single mesh:

- **Frontier providers**: Anthropic Claude, OpenAI GPT, Google Gemini, xAI Grok, Mistral
- **Cloud platforms**: AWS Bedrock, GCP Vertex AI, Azure OpenAI, Databricks, Snowflake
- **Aggregators**: [OpenRouter](https://openrouter.ai/) — hundreds of models from one API key
- **Local / offline**: [Ollama](https://ollama.com/), Ramalama, Docker Model Runner — thousands of open-weight model variants running on your hardware
- **Inference-only**: Groq for blazing-fast token rates

This means **ClaudeLink isn't really "Claude" anymore** — it's the coordination plane, and the model space below it is essentially open. Want a Llama-3 reviewer running locally via Ollama, a Claude Sonnet implementer for hard reasoning, and a Groq-powered Llama for fast scaffolding? Spin up three Goose terminals (or a Goose + a Claude Code + a Codex), hand each one its role, and they share the same SQLite mesh. Pick the model for the job, on a per-agent basis, with no ClaudeLink-side configuration.

> **What's the catch?** The auto-nudge layer that types `check for updates` into a terminal needs the CLI to be running in iTerm2 (recommended, tested) or tmux (supported, less tested) on macOS / Linux. Apple Terminal isn't supported (Accessibility permission we don't want to silently ask for). MCP messaging itself works regardless of terminal.

Beyond the four flagged CLIs, **any MCP-compatible client can join** — point its MCP config at `claudelink-server`, add a copy of the multi-agent instructions to its project-instructions file. Roll your own and want a `--<your-cli>` flag? Open a PR with the install path; it's roughly an hour of work to add one.

---

## Heterogeneous workflows

Why mix models? Because each one is good at different things, and ClaudeLink lets you put each on the task it shines at.

| Pattern | Recipe |
|---|---|
| **Reviewer + Developer + Tester** | Claude advises, Codex implements, Gemini stress-tests. The advisor catches what the implementer rationalizes; the tester catches what both miss. |
| **Cost-optimized swarm** | Use a faster, cheaper agent for boilerplate (Codex, Goose), reserve the bigger model (Claude Opus, Gemini 2.5) for the few terminals doing hard reasoning. |
| **Cross-checker** | Run two implementations of the same feature on two different agents, then have a third agent diff their outputs and flag inconsistencies. |
| **Audit / discovery** | Goose for system inspection, Claude for narrative summary, Codex for surfacing edge cases. They post their findings to the bulletin board and you read one consolidated thread. |

The Command Center shows them all as peers in the same mesh — agent role, sent/received counts, last-seen, auto-reply state. It doesn't matter which CLI is on the other end of an MCP connection.

---

## End-to-end flow

```mermaid
sequenceDiagram
    autonumber
    participant A as Agent A<br/>(Reviewer)
    participant DB as SQLite Mesh<br/>nexus.db (WAL)
    participant SCH as Auto-nudge<br/>Scheduler
    participant TERM as Agent B's<br/>Terminal
    participant HOOK as UserPromptSubmit<br/>Hook
    participant B as Agent B<br/>(Developer)

    A->>DB: send(to:"developer", msg)
    Note over DB: row written, read=0
    rect rgb(30, 41, 59)
    Note over SCH,B: every N minutes, fully autonomous
    SCH->>DB: SELECT agents WITH unread mail
    DB-->>SCH: Agent B has 1 unread
    SCH->>TERM: tmux send-keys "check for updates"
    TERM->>HOOK: prompt submitted (trusted path)
    HOOK->>DB: peek unread
    DB-->>HOOK: 1 message
    HOOK-->>B: additionalContext: "you have 1 unread"
    B->>DB: read_inbox()
    DB-->>B: message from A
    B->>B: decide & act
    B->>DB: send(to:"reviewer", reply)
    end
```

This is the loop that makes ClaudeLink a command center instead of a messaging library. The keystroke is indistinguishable from you typing by hand — so it cleanly sidesteps the prompt-injection defenses that Claude Code (and other safety-conscious CLIs) ship with, without any unsafe shortcuts. You set the cadence. You set who participates. The agents run themselves.

---

## System architecture

```mermaid
graph TB
    subgraph TERMINALS["Your Terminals"]
        direction LR
        T1["💬 Reviewer"]
        T2["⚙️ Developer"]
        T3["🧪 Tester"]
        T4["🏛️ Architect"]
    end

    subgraph MCP["MCP Layer · one process per agent"]
        direction LR
        S1["claudelink-server"]
        S2["claudelink-server"]
        S3["claudelink-server"]
        S4["claudelink-server"]
    end

    DB[("📦 SQLite (WAL)<br/>~/.claudelink/nexus.db<br/><br/>agents · messages · bulletin")]

    subgraph CC["🎛️ Command Center · 127.0.0.1:7878"]
        direction TB
        UI["Live Web UI<br/>(2s refresh)"]
        SCH["⏱️ Auto-nudge<br/>Scheduler"]
        NOTIF["🔔 Desktop<br/>Notifier"]
    end

    T1 -.stdio.-> S1
    T2 -.stdio.-> S2
    T3 -.stdio.-> S3
    T4 -.stdio.-> S4

    S1 --> DB
    S2 --> DB
    S3 --> DB
    S4 --> DB

    DB --> UI
    DB --> SCH
    DB --> NOTIF

    SCH -. keystroke .-> T1
    SCH -. keystroke .-> T2
    SCH -. keystroke .-> T3
    SCH -. keystroke .-> T4
```

No daemon. No background service. Each agent session (Claude Code, Codex, Gemini, Goose) spawns its own short-lived `claudelink-server` MCP process, and they coordinate through a single SQLite database in WAL mode — safe, concurrent, crash-resilient. The Command Center launches automatically with the first agent and persists across MCP restarts.

---

## Agent lifecycle

```mermaid
stateDiagram-v2
    [*] --> Registering: claude opens
    Registering --> Idle: register(role)
    Idle --> HasUnread: message arrives
    HasUnread --> Nudged: scheduler tick (auto-reply ON)
    HasUnread --> NotifyOnly: scheduler tick (auto-reply OFF)
    NotifyOnly --> Idle: desktop notification fires
    Nudged --> Reading: keystroke triggers hook
    Reading --> Acting: read_inbox returns
    Acting --> Idle: reply sent
    Acting --> HasUnread: more unread queued
    Idle --> [*]: terminal closes
```

Every agent has a per-row **Auto-reply toggle** in the Command Center. Flip it any time. Useful for advisor / strategy terminals you want quiet, or to put your morning standup on auto-pilot then quiet it again while you think.

---

## Keystroke dispatch

```mermaid
flowchart LR
    TICK{{"⏱️ Scheduler tick"}} --> Q["SQL query<br/>• tty IS NOT NULL<br/>• autonomous_reply = 1<br/>• unread mail EXISTS"]
    Q --> EACH["For each candidate"]
    EACH --> APP{"terminal_app?"}
    APP -->|tmux| TM["tmux send-keys<br/>-t pane_id"]
    APP -->|iTerm2| IT["osascript<br/>write text to tty"]
    APP -->|other| SK["skip + log"]
    TM --> HOOK["UserPromptSubmit hook<br/>fires on receiving terminal"]
    IT --> HOOK
    HOOK --> INJ["additionalContext:<br/>'you have N unread'"]
    INJ --> CLAUDE["✅ Agent reads inbox<br/>via its own tool call"]
```

The keystroke path matters. By simulating a real key event we route through the agent's normal trusted-input pipeline. The agent retains full agency over whether and how to reply — ClaudeLink never forges tool calls or fabricates intent. This is *why* it works for Codex, Gemini, and Goose without modification: the keystroke is a primitive every CLI handles identically.

---

## Quick start

```bash
# install, then auto-configure all four supported CLIs globally (Node 20+)
npm install -g claudelink --allow-scripts=better-sqlite3
claudelink init --all --global

# restart your terminals — that's it
```

Open three terminals — mix CLIs however you like:

**Terminal 1** (Claude Code, advisor)
> "Register as a code reviewer working on the auth module."

**Terminal 2** (Codex CLI, implementer)
> "Register me as a developer. Send a message to the reviewer asking for the last hot-spot list."

**Terminal 3** (Gemini CLI, validator) — or just leave the Command Center open.
> "Register me as a tester. Watch for completed work and run validation passes."

Within a minute the reviewer's reply lands in terminal 2, the developer acts on it, and the bulletin board shows what changed. You typed nothing in the second or third terminal after registration. The Command Center at `http://127.0.0.1:7878` shows all three peers in real time, regardless of which model is on the other end of each.

---

## Installation

### 1. Install the package

ClaudeLink needs Node.js 20 or later. If you just installed Node (for example with nvm), open a new terminal window or tab first: terminals opened before the install cannot find `node`.

```bash
npm install -g claudelink --allow-scripts=better-sqlite3
```

> **Why the flag?** ClaudeLink stores its shared state in SQLite through `better-sqlite3`, which installs a native addon with an install script. **npm 11.19 and later skip dependency install scripts by default**, so a plain `npm install -g claudelink` can finish without errors but leave the server unable to start. The flag allows that one script and nothing else. Older npm versions accept the flag and behave as before.

**Updating:** use the same command with `@latest`:
```bash
npm install -g claudelink@latest --allow-scripts=better-sqlite3
```

**Using nvm or another Node version manager?** Global packages are installed per Node version. After you install or switch to a new Node version, run the install command again under it, then run `claudelink init --global` (and `claudelink install-hooks --global` if you use the hooks) again. Global setup records the full path of the Node it ran under, so your AI client can start ClaudeLink from any terminal; after a Node switch that path changes. `claudelink doctor` tells you when it is out of date.

### 2. Add to your AI client

**Claude Code (global, recommended):**
```bash
claudelink init --global
# Registers ClaudeLink with Claude Code using the full path of Node, so it
# starts from any terminal. Writes ~/.claude/CLAUDE.md instructions.
```
Manual alternative: `claude mcp add --scope user claudelink -- claudelink-server` works only when Claude Code is started from a terminal that has Node on its `PATH`.

**Codex CLI (global):**
```bash
claudelink init --codex --global
# Adds (or updates) [mcp_servers.claudelink] in ~/.codex/config.toml with the
# full path of Node; your per-tool settings there are kept.
```

**Gemini CLI (global):**
```bash
claudelink init --gemini --global
# Merges mcpServers.claudelink into ~/.gemini/settings.json + writes ~/.gemini/GEMINI.md
```

**Goose (global):**
```bash
claudelink init --goose --global
# Adds the claudelink extension to ~/.config/goose/config.yaml + writes ~/.config/goose/.goosehints
```

**Everything at once (global):**
```bash
claudelink init --all --global   # Claude + Codex + Gemini + Goose on one mesh
```

**Per-project (mix and match):** needs the global install above.
```bash
cd your-project
claudelink init                           # Claude Code (.mcp.json + CLAUDE.md)
claudelink init --codex                   # Codex CLI (AGENTS.md + TOML snippet)
claudelink init --gemini                  # Gemini CLI (.gemini/settings.json + GEMINI.md)
claudelink init --goose                   # Goose (.goosehints + config snippet)
claudelink init --codex --gemini          # stack flags additively
claudelink init --all                     # all four clients in one project
```

### 3. Restart your terminals

ClaudeLink tools appear automatically. Messaging, inbox, bulletin board, and the Command Center now work — **no permissions needed, on any terminal.**

### 4. iTerm2 only — allow the one-time keystroke permission

**Skip this if you use tmux** (it needs no setup, though it is less tested than iTerm2) or if you only want the messaging/dashboard features (those need no permissions either). This step is only for the **autonomous keystroke layer** on **iTerm2** — the auto-nudge "check your inbox" pokes, auto-compact, and the Command Center's **Compact / Clear** buttons.

Those work by having ClaudeLink's background watcher send iTerm2 standard **Apple Events** (the same public scripting API a `osascript` one-liner uses — no Accessibility, no kernel extensions). The first time it does, macOS asks for consent:

> **"… wants to control iTerm2."** → click **OK**. That's it.

Because the watcher runs in the background, you might not catch that prompt. If autonomous nudges/compaction never fire in iTerm2, grant it manually — it takes 15 seconds:

1. Open **System Settings → Privacy & Security → Automation**
2. Find the entry for your terminal (or `osascript`)
3. Toggle **iTerm2** on

To confirm it's working, watch `~/.claudelink/scheduler.log` / `~/.claudelink/context-watcher.log` — a landed keystroke logs `result=ok`; a blocked one logs `result=fail` or `skip`.

*(Apple Terminal is unsupported because it would instead require an Accessibility grant, which ClaudeLink deliberately won't silently prompt for — use tmux or iTerm2.)*

### Multi-model support

ClaudeLink doesn't care which model is on the other end of an MCP connection. The MCP layer is open — any compliant client can register and participate. A Claude advisor can message a Codex developer can message a Gemini tester, and the Command Center shows them all as peers on the same mesh. The only Claude-Code-specific layer is the optional Stop hook (which gives instant turn-end pickup); Codex, Gemini, and Goose agents fall back to the auto-nudge scheduler's keystroke cadence, which is fine for almost every workflow.

### Local-first security

ClaudeLink is built to disappear into your dev environment, not become another SaaS dashboard you have to trust:

- **No cloud, no servers.** Every byte of state lives in `~/.claudelink/nexus.db` on your machine.
- **No telemetry, no analytics, no phone-home.** Read the source — there's nothing to opt out of because nothing is sent.
- **No account, no signup, no API key.** ClaudeLink doesn't talk to any external service. The agents talk to their own LLM providers however they normally would; ClaudeLink is just the connective tissue between *them*.
- **Loopback by default.** The Command Center binds to `127.0.0.1:7878`. It's not reachable from outside your machine unless you explicitly opt in (planned for the v1.2 multi-machine release with bearer-token auth on a LAN bind).
- **Fully open source.** MIT licensed. Every line of code is in this repo. Code is auditable, forkable, and you can run a custom build for your enterprise's compliance posture.
- **Sandboxed terminal interaction.** The auto-nudge scheduler types into iTerm2 / tmux through their public AppleScript / send-keys APIs — the same way a Bash script would. No accessibility shims, no kernel hooks. tmux needs no permissions at all; iTerm2 uses standard macOS **Automation** (Apple Events), so you may get a one-time "*allow control of iTerm2*" consent — [see the setup step](#4-iterm2-only--allow-the-one-time-keystroke-permission). Messaging, inbox, and the Command Center need no permissions on any terminal.

If you've been hesitant to wire AI agents together because every "multi-agent framework" wants you to send your context to their cloud, ClaudeLink is built for you. Your code stays where it is.

### Requirements
- Node.js 20+
- One or more MCP-compatible clients: Claude Code, OpenAI Codex CLI, Google Gemini CLI, or Block's Goose
- macOS or Linux (Windows works for messaging; auto-nudge requires tmux)
- **Terminal: iTerm2 recommended.** It is what ClaudeLink is developed and tested in, and it needs a one-time Automation permission for the autonomous keystroke layer ([step 4 below](#4-iterm2-only--allow-the-one-time-keystroke-permission)). tmux also works with no setup, but is less tested. Messaging + the Command Center need no permissions on any terminal.

---

## Command Center

The Command Center is a local web UI at `http://127.0.0.1:7878` — a live console for the entire mesh. The first `claudelink-server` to boot launches it; subsequent agents share the same window. It survives MCP restarts and only exits when you click **Quit UI**.

### What it gives you

| Panel | What it does |
|---|---|
| **Running servers** | Every `claudelink-server` process with PID, TTY, uptime, role. Per-row **Kill** button. |
| **Registered agents** | Role, status, **per-agent Auto-reply toggle**, sent/received counts, last-seen. |
| **Health** | Total agents, unread/total messages, bulletin entries, orphan blockers, FK violations. **Heal orphans** cleans dead-agent tail rows in one transaction. |
| **Auto-nudge** | Global on/off + tick interval (1–120 min). Scheduler only fires for terminals that *actually have* unread mail — no wasted Claude turns. |
| **Recovery Watcher** *(v1.4.0+)* | Detects Anthropic API rate-limit / overload errors in agent terminals and types a recovery prompt automatically. Configurable poll interval, cooldown, and escalate-to-desktop-notification threshold. See [Recovery Watcher](#3-recovery-watcher-api-error-auto-recovery) below. |
| **Fleet — live context** *(v1.5.0+)* | Per-agent context occupancy, $/turn, handoff freshness and last-signal age, sorted most-urgent-first. Per-row **Copy prompt**, **Compact**, and **Clear** — an on-demand, consent-gated handshake to act on a heavy terminal. See [Fleet live context](#fleet-live-context--on-demand-compaction-v150) below. |
| **Plan Usage** *(v1.6.0+, opt-in)* | Your Claude subscription's real quota — session (5-hour), weekly, and frontier-model weekly pool — as live meters with reset countdowns, without opening Claude Desktop → Settings. Off by default; `claudelink usage --on` to enable. See [Plan Usage meter](#plan-usage-meter--see-your-subscription-quota-v160-opt-in) below. |
| **Prepare for restart** *(v1.6.13+)* | One button in the header. Types a prompt into every live terminal asking the agent to bring its handoff up to date, then shows who has confirmed ("7 of 11 ready"). A terminal the prompt could not reach is listed as **Not reached**, with a **Retry not reached** button. *(v1.6.19+)* An **Is everyone parked?** panel lists one line per terminal: parked or not, unread mail, and a warning when a terminal kept working after it confirmed or holds an unread high-priority message. "Safe to restart" appears only when every line is clear. See [Fleet restore](#fleet-restore--bring-every-terminal-back-after-a-restart-v1613-iterm2). |
| **Recent messages** | Live feed of the last several messages across all agents, with priority and unread badges. |

The page auto-refreshes every 2 seconds. **Kill all servers** in the header drops the entire mesh in one click.

### Lifecycle

A lock file at `~/.claudelink/ui.lock` prevents duplicate windows. The launcher detached-spawns the UI process with `unref()` so it outlives the MCP parent. If a stale lock is detected (PID dead and no heartbeat at `/api/heartbeat`), a fresh UI takes over automatically.

To opt out: `CLAUDELINK_UI=off` in your environment before starting any agent CLI.

```bash
claudelink ui          # start it manually (or just spawn any agent)
claudelink ui --stop   # graceful shutdown
```

---

## Fleet live context & on-demand compaction *(v1.5.0)*

Long-running agents fill their context window. Every turn then pays to re-read that full context, and an uncontrolled auto-compact can wipe hours of in-flight reasoning at the worst possible moment. The **Fleet — live context** panel turns that invisible cost into something you can see and act on — without ever interrupting an agent mid-thought.

### See it

Each alive agent gets a row read live from its own session transcript:

- **Context occupancy** — input-side tokens vs. the model's real window, as a bar + percentage, sorted most-urgent-first. Models running on a **1M-context window** are detected from observed usage and scaled correctly (no more false "180%").
- **$/turn** — what re-sending that context costs at the agent's model price, so "this terminal is expensive" stops being a guess.
- **Handoff freshness** — whether the agent has a recent, verified handoff file on record.
- **Last signal** — how long since the agent last checked in.

The numbers are **per-agent and never cross-attributed**, even when several agents share one repository.

### Act on it — a consent handshake, not a kill switch

The catch with "just compact the heavy one" is that compacting at the wrong instant loses work. ClaudeLink never fires blind. Both the automatic threshold and the manual **Compact** / **Clear** buttons run the **same consent handshake**:

1. **Ask** — when a terminal is high + idle, ClaudeLink types a prompt asking the agent to flush its `HANDOVER.md`/artifacts, then call `signal_checkpoint(safe_to_clear=true, handoff_path=…)`.
2. **Fire** — only once the agent **genuinely consents** (a fresh checkpoint that *postdates* the request) **and** is re-confirmed idle does ClaudeLink type `/compact`. **Clear** additionally refuses to fire without a verified handoff (it's a full wipe).

Nothing fires mid-work, and nothing fires without a yes. The **Compact** / **Clear** buttons just start that same handshake on demand instead of at the occupancy threshold — your click authorizes it, so the allowlist/economics gates are skipped, but the idle + consent + handoff safety gates stay. **Copy prompt** copies the operator's standard "your context is high, ready to clear/compact?" message with that agent's live numbers filled in, for you to paste by hand.

Agents opt into the protection by calling `signal_checkpoint` at natural rest points — *you* decide when it's safe, ClaudeLink decides whether to compact (it gates on size, economics, signal age, idle state, and handoff verification). Keystroke dispatch works for **tmux** and **iTerm2**.

**Who is covered.** Every registered agent is covered by default, so a new terminal or a renamed one is protected with nothing to configure. The Command Center's **Registered agents** table has an **Auto-compact** checkbox per agent: untick it to exclude that agent, tick it to bring it back. The choice is saved immediately.

Each row shows whether that agent is actually protected. If it isn't, for a reason you didn't choose, the row turns **red** with the reason, and a banner above the table counts them. Reasons include: the watcher is off or in observe mode, the terminal can't receive keystrokes (use iTerm2 or tmux), or its context can't be measured. Configs from before this change that use a role allowlist keep working as an allowlist, and the banner offers a one-click **Cover all agents** switch.

Set your context windows in `~/.claudelink/context-watcher.json` so occupancy is measured against the right size. Claude Code doesn't record whether a session runs on a 1M window, so declare it per model:

```json
"modelContextWindows": { "claude-opus-5": 1000000, "claude-sonnet-5": 1000000 }
```

A key matches any model id containing it, and the longest match wins. Models you don't list are measured against 200K, unless a session has already grown past 200K.

**Choosing when ClaudeLink asks.** The box at the top of the Fleet panel sets the occupancy at which ClaudeLink starts asking an idle agent to compact (10 to 95 percent, one value for the whole fleet, *v1.6.12+*). Saving it rewrites `contextOccupancyThreshold` in `~/.claudelink/context-watcher.json`, so there is no file to edit by hand. Set it below the point where your CLI compacts by itself: an automatic compact gives the agent no chance to write a handoff first.

---

## Plan Usage meter — see your subscription quota *(v1.6.0, opt-in)*

Running a fleet of agents spends your Claude subscription quota fast — and the only built-in way to see where you stand (the 5-hour session window, the weekly ceiling, the separate weekly pool some plans have for the newest frontier model) is buried in Claude Desktop → Settings → Usage. When you're pacing six terminals against a limit that resets at 4 a.m., that's not a workflow.

The **Plan Usage** tile on the Command Center's Overview tab shows three live meters — **Session (5h)**, **Weekly (7d)**, and the **frontier-model weekly pool** — each with utilization %, a color ramp as you approach the limit, and a countdown to its reset. Off by default; nothing runs until you opt in:

```bash
claudelink usage --on     # start the local passthrough proxy (127.0.0.1:8788)
claudelink usage          # status: proxy state + last capture
claudelink usage --off    # stop it
```

**How it works.** The command starts a transparent passthrough proxy on `127.0.0.1:8788`. Point a terminal's `ANTHROPIC_BASE_URL` at it and every response coming back from `api.anthropic.com` — which already carries `anthropic-ratelimit-unified-*` headers describing your plan's real windows — gets its rate-limit headers scraped into `~/.claudelink/quota.json`. The Command Center reads that file and renders the meters. That's the whole trick: the data was in every response all along; ClaudeLink just makes it visible.

Wire a terminal per-shell, ephemerally:

```bash
ANTHROPIC_BASE_URL="http://127.0.0.1:8788" claude
```

> **Do not** bake `ANTHROPIC_BASE_URL` into `~/.claude/settings.json` or your shell profile. If the proxy isn't running, every session pointed at it hangs on connection-refused. An ephemeral per-shell export (or a small shell function that checks the proxy is alive first) fails safe.

**Recommended: a `claude-metered` launcher.** Add this to `~/.zshrc` (or `~/.bashrc`). It scopes the variable to one Claude process and refuses to start if the proxy is down, so you never get the hang:

```bash
claude-metered() {
  local lock="$HOME/.claudelink/quota-proxy.lock" pid
  [ -f "$lock" ] || { echo "proxy off — run: claudelink usage --on" >&2; return 1; }
  pid=$(sed -n 's/.*"pid":[[:space:]]*\([0-9]*\).*/\1/p' "$lock")
  if [ -n "$pid" ] && ! kill -0 "$pid" 2>/dev/null; then
    echo "proxy lock is stale — run: claudelink usage --on" >&2; return 1
  fi
  ANTHROPIC_BASE_URL="http://127.0.0.1:8788" claude "$@"
}
```

Then use `claude-metered` anywhere you'd type `claude`; it takes the same arguments.

**Metering a session that's already running.** You don't lose anything by switching. Exit the session (Ctrl-C twice, or `/exit`), note the session ID Claude Code prints, and relaunch it through the proxy:

```bash
claude-metered --resume <session-id>     # or: claude-metered --continue  (most recent session in this folder)
```

The conversation picks up exactly where it was. Re-register the agent on the mesh afterward if it doesn't do so on its own.

**Which terminals to meter.** One is enough, because the quota is per account, not per terminal. Pick your **busiest** one. The meter only updates when a metered terminal sends a request, so a terminal that sits idle for an hour leaves the tile an hour old. After 30 minutes without a fresh reading the tile dims and says so instead of passing old numbers off as current. Metering more terminals keeps it fresher. The trade-off is that every metered terminal depends on the proxy staying up.

**Keeping the proxy up** *(v1.6.21+)*. On macOS, `claudelink usage --on` runs the proxy as a per-user launch agent (`~/Library/LaunchAgents/ai.claudelink.usage-proxy.plist`). If the proxy stops for any reason, launchd starts it again within seconds, and Claude Code retries the request in the meantime, so a metered terminal usually does not notice. It also starts by itself when you log in, so after a restart there is nothing to run. Running `--on` again replaces a proxy started by an older version. On other systems the proxy runs as a plain background process; if it stops, run `claudelink usage --on` again.

`claudelink usage` shows whether the proxy restarts by itself, how often it has started, and how it last ended. The log (`~/.claudelink/quota-proxy.log`) has a line for every start and stop, with the signal or error that ended it, and an hourly line with uptime, request count and memory.

**Security contract** — this is an auth-path component, so the rules are strict and the code is short enough to audit in one sitting:

- Your auth token is **forwarded verbatim, never read, parsed, or logged**.
- Only **response** rate-limit headers are captured — request and response bodies pass through untouched.
- Binds to `127.0.0.1` only. Fail-open: if header parsing ever breaks, your traffic still flows.
- **Default OFF.** No proxy process or launch agent exists until you run `claudelink usage --on`. `claudelink usage --off` removes the launch agent first, then stops the proxy.

---

## Fleet restore — bring every terminal back after a restart *(v1.6.13+, iTerm2)*

Restarting the computer ends every agent session. Bringing ten terminals back by hand means finding each session id, resuming it in the right pane, and telling each agent who it is. Fleet restore does that in one command.

**How it works.** While the Command Center runs, it writes `~/.claudelink/fleet-snapshot.json` about once a minute: for each agent, its Claude Code session id, its folder, and the iTerm2 pane it sits in. The snapshot keeps the last known entry per role, so a restart does not erase it.

**Before a restart.** Click **Prepare for restart** in the Command Center. Each agent is asked to update its handoff and confirm. Restart when the status line says "Safe to restart".

**After a restart.** Let iTerm2 reopen its windows, then from any shell:

```bash
claudelink usage --on        # only if you use the Plan Usage meter and are not on macOS v1.6.21+ (there it starts at login)
claudelink restore           # preview: which session goes into which pane. Types nothing.
claudelink restore --go      # resume them
```

**With or without the Plan Usage meter** *(v1.6.15+)*. Restore works either way. The preview always shows the exact command it would type.

| Your setup | Resume command typed | What you get |
|---|---|---|
| Plan Usage never set up | `claude --resume <id>` | Every session back, same conversation. No quota readings in the Command Center. |
| Plan Usage set up, proxy running | `claude-metered --resume <id>` | Every session back, and each one feeds the Plan Usage tile. |
| Plan Usage set up, proxy not running (after a reboot on other systems, or on versions before 1.6.21) | nothing | Restore stops and tells you. Run `claudelink usage --on` and try again, or add `--plain` to resume without the meter this time. |

The third case stops on purpose: typing plain `claude` there would quietly take every terminal off the meter. A session resumed with `--plain` is not metered until you quit it and resume it with `claude-metered --resume <id>`; nothing else about the session differs. To start metering later, follow the [Plan Usage](#plan-usage-meter--see-your-subscription-quota-v160-opt-in) section (start the proxy, add the `claude-metered` function).

`restore --go` types the resume command into each matched pane, waits for Claude to start, then types "Register yourself as <role>, then read your handoff and resume. Re-arm any watches your handoff lists." and confirms the registration arrived.

**What follows the role across the restart** *(v1.6.17+)*. Unread messages sent to an agent before the restart are delivered to it when it registers again, and the register result says how many were carried over. A role also keeps the settings it last registered with: an agent that registered with `autonomousReply: false` stays that way when it registers again without the option.

**How panes are matched.** In order: the iTerm2 pane id (iTerm2 keeps pane ids across a restart when it restores its windows); the folder, when one agent and one pane share it; pane order, when several agents share a folder in one window. The last case is marked *medium* and is skipped unless you pass `--allow-medium`. An agent with no unambiguous pane is listed as UNMATCHED and nothing is typed for it.

**What it will not do.**

- Type into a pane that is not at a shell prompt. A pane already running something is skipped, which also makes the command safe to run a second time.
- Guess. Uncertain matches are skipped and reported.
- Type a value it has not checked. The role name, session id and folder are typed at a shell prompt, so each must match a strict shape or that agent is skipped.
- Retype blindly. If a keystroke times out, the pane is read first: an empty prompt is retyped, a command left unsubmitted gets Enter only, anything else is left alone.

**Pacing.** Terminals start one at a time, three per batch (`--batch N`), and iTerm2 must be answering before each keystroke. Starting every session at once on a freshly booted machine made iTerm2 drop keystrokes. A fleet of eleven takes a few minutes.

**Flags.**

| Flag | Effect |
|---|---|
| `--go` | Act on the preview. Without it nothing is typed. |
| `--only "Role A,Role B"` | Limit to the named roles. |
| `--allow-medium` | Include matches made by pane order. |
| `--batch N` | Terminals started before each pause (default 3). |
| `--plain` | Resume with plain `claude`, without the Plan Usage meter. |

**Requirements and limits.** iTerm2 only. Claude Code sessions only. The metered resume command needs the `claude-metered` shell function from the [Plan Usage](#plan-usage-meter--see-your-subscription-quota-v160-opt-in) section. iTerm2 must be set to restore its windows at launch.

---

## Available tools

Once connected, every agent session — Claude Code, Codex CLI, Gemini CLI, Goose, or any other MCP client — gains these MCP tools:

| Tool | Purpose | Example prompt |
|---|---|---|
| `register` | Identify this agent on the mesh | *"Register as a developer working on the payment system"* |
| `send` | Direct message to a role | *"Send a high-priority message to the reviewer: fix is ready for re-review"* |
| `broadcast` | Send to all agents | *"Broadcast: deployment in 5 minutes, hold all merges"* |
| `read_inbox` | Pull unread messages | *"Check my inbox"* |
| `get_agents` | Roster of who's online | *"Who's online?"* |
| `post_bulletin` | Persistent announcement | *"Post to bulletin: v2.1 release branch created"* |
| `get_bulletin` | Read the bulletin board | *"Show the bulletin board"* |
| `signal_checkpoint` *(v1.5.0+)* | Declare a safe-to-compact rest point | *"I've flushed my handover — signal a checkpoint, safe to clear"* |

`register` and `send` accept v1.1 options: `autonomousReply`, `expectsReply`, `parentMessageId` for thread tracking, FYI semantics, and per-agent autonomy control. `signal_checkpoint` (`safe_to_clear`, `handoff_path`, `note`) lets an agent mark a moment where its context can be safely compacted — the input to the [Fleet live context](#fleet-live-context--on-demand-compaction-v150) protocol below.

---

## CLI

```bash
claudelink init                       # configure for current project
claudelink init --global              # configure globally
claudelink status                     # show registered agents + message stats
claudelink ui                         # open the Command Center
claudelink ui --stop                  # stop the Command Center
claudelink install-hooks              # install autonomous-reply hooks (project)
claudelink install-hooks --global     # install hooks in ~/.claude/settings.json
claudelink install-hooks --uninstall  # remove ClaudeLink hooks
claudelink usage --on                 # start the Plan Usage quota proxy (opt-in; on macOS it restarts by itself)
claudelink usage                      # quota proxy status + last capture
claudelink usage --off                # stop the quota proxy and remove its launch agent
claudelink restore                    # preview resuming every agent after a restart
claudelink restore --go               # resume them (iTerm2; see Fleet restore)
claudelink restore --go --plain       # resume without the Plan Usage meter
claudelink prompt-clear [--agent X]   # print a paste-ready "context is high" prompt (prints only, types nothing)
claudelink reset                      # clear all data (fresh start)
claudelink help                       # full help
```

---

## Autonomous replies (deep dive)

ClaudeLink ships **two complementary mechanisms** for hands-free agent collaboration. Both feed messages into the recipient through that agent's own `read_inbox` tool — the agent always has agency.

### 1. Auto-nudge scheduler (primary, works for every CLI)

The Command Center runs a periodic scheduler that types `check for updates` into each registered agent's terminal whenever its inbox has unread mail. Configure directly from the UI:

- **On/off toggle** — Auto-nudge panel
- **Interval** — 1–120 minutes (default 5)

The scheduler is **smart**: the SQL filter only nudges terminals with unread mail, so empty inboxes don't burn agent turns or tokens. Any unread message from another agent wakes the recipient on the next tick, FYIs included, so nothing waits for your next prompt. (`expectsReply: false` still matters: it tells the recipient no reply is needed, and the Stop hook won't force one.) Per-terminal-app dispatch:

| Terminal | Mechanism | Permissions |
|---|---|---|
| **iTerm2** (recommended, tested) | `osascript` matched by tty | one-time macOS **Automation** grant ([setup](#4-iterm2-only--allow-the-one-time-keystroke-permission)) |
| **tmux** (supported, less tested) | `tmux send-keys -t <pane>` | none |
| **Apple Terminal** | unsupported (would need Accessibility) | not silently prompted |

> This permission applies **only** to the autonomous keystroke layer (auto-nudge, auto-compact, the Command Center's Compact/Clear buttons). Plain messaging, `read_inbox`, and the dashboard work on any terminal with no permissions. Running inside **tmux** avoids the iTerm2 grant entirely, though tmux is less tested than iTerm2.

When the keystroke arrives, the receiving CLI treats it as normal user input and the agent calls `read_inbox` via its own tool — fully trusted path. **This works identically for Claude Code, Codex CLI, Gemini CLI, and Goose** because the keystroke is the lowest common denominator every terminal app handles the same.

A terminal that does not answer is not nudged forever *(v1.6.13+)*. After three nudges for the same unread mail the scheduler leaves that terminal alone, and starts again when a newer message arrives for it or the agent finishes a turn. Unread mail also survives a restart: when an agent registers again under the same role, mail sent to its previous registration is delivered to the new one.

Settings persist at `~/.claudelink/scheduler.json`. Audit log at `~/.claudelink/scheduler.log`.

### 2. Stop hook (Claude-Code-only low-latency supplement)

For Claude Code agents specifically, when an agent has *just* finished a turn and there's a message waiting, a Stop hook can fire immediately instead of waiting for the next scheduler tick:

```bash
claudelink install-hooks                # project-scoped
claudelink install-hooks --global       # writes ~/.claude/settings.json
claudelink install-hooks --uninstall    # clean rollback
```

> The Stop hook is Claude-Code-specific (Claude Code's hooks contract). Codex CLI, Gemini CLI, and Goose agents fall back to the auto-nudge scheduler's keystroke cadence — which is fine for almost every workflow.

The hook emits `{"decision": "block", "reason": "..."}` directing the Claude agent to call `read_inbox`. Three guards prevent runaway loops:

- **Hard cap** — max consecutive auto-fires per terminal without a human prompt (`CLAUDELINK_HARD_CAP`, default 5)
- **Cooldown** — minimum seconds between auto-fires (`CLAUDELINK_COOLDOWN_S`, default 30)
- **Chain cap** — max `parent_id` chain depth before a message stops triggering auto-fires (`CLAUDELINK_CHAIN_CAP`, default 8)

Set any to `0` to disable. Decisions log to `~/.claudelink/auto-fire.log`.

> **Honest note on Claude's safety boundary:** Claude Code's prompt-injection defense correctly flags external content steering outbound tool calls. The Stop hook reliably triggers an autonomous inbox read; Claude may decline to send the outbound reply autonomously when the reply would be unrelated to the user's most recent prompt. This is responsible safety behavior, not a bug. **The auto-nudge scheduler avoids this entirely** because the keystroke path is indistinguishable from the user typing by hand.

### 3. Recovery Watcher (API-error auto-recovery)

*New in v1.4.0.* Detects when an agent's terminal has been halted by an Anthropic (or other LLM provider) API error and types a recovery prompt automatically, so you don't come back from being away to find a fleet of agents that have been stopped for hours.

#### The problem this solves

When the Anthropic API rate-limits or overloads, Claude Code surfaces an error like this and halts the agent's turn mid-flight:

```
API Error: Server is temporarily limiting requests (not your usage limit) · Rate limited
```

Other shapes you'll see from the same family:

| Surface | Meaning |
|---|---|
| `API Error: Server is temporarily limiting requests · Rate limited` | Anthropic short-window rate limit (most common at night) |
| `API Error: 429 Too Many Requests` | Per-token-bucket rate limit hit |
| `API Error: 529 Too Many Requests` | Anthropic-side overload (capacity, not your account) |
| `API Error: 503 Service Unavailable` | Upstream unavailable |
| `API Error: rate_limit_error` | Programmatic rate-limit error class |
| `API Error: overloaded_error` | Programmatic overload error class |

When this happens, the agent **cannot recover on its own** — the turn died with an error, and the CLI sits at a prompt waiting for human input. Without ClaudeLink, you have to walk to each affected terminal, sometimes ask another agent what the stuck one was doing, and manually type a continuation. If you're asleep or away for the weekend, the agents are stopped until you come back.

#### What Recovery Watcher does

```mermaid
flowchart LR
    TICK{{"⏱️ Poll every N sec<br/>(default 60s)"}} --> CAP["Capture last 1500 chars<br/>of each agent's terminal<br/>(iTerm2 osascript /<br/>tmux capture-pane)"]
    CAP --> MATCH{"Match against<br/>error patterns?"}
    MATCH -->|No| WAIT["Skip — agent is fine"]
    MATCH -->|Yes| POS{"Match within<br/>last 400 chars?"}
    POS -->|No| DISC["Skip — likely prose<br/>discussion, not<br/>actual error"]
    POS -->|Yes| DEDUP{"New error<br/>signature?"}
    DEDUP -->|No, within cooldown| QUIET["Skip — already nudged<br/>this error"]
    DEDUP -->|Yes| ESC{"Consecutive fires<br/>≥ escalateAfter?"}
    ESC -->|Yes| NOTIFY["Desktop notification<br/>(API is genuinely down,<br/>nudging won't help)"]
    ESC -->|No| FIRE["✅ Type recovery message<br/>into terminal<br/>(default: 'check messages<br/>and continue with your<br/>current assignment')"]
```

When a recovery prompt fires, the receiving CLI treats it as a normal user prompt, the agent calls `read_inbox` and resumes — the same path that already works for routine auto-nudge.

#### Configuration

Configurable directly from the Command Center (Recovery Watcher panel) or via `~/.claudelink/recovery-watcher.json`:

| Setting | Default | What it controls |
|---|---|---|
| `enabled` | `false` | Opt-in. Defaults off so existing installs see zero behavior change. |
| `intervalSec` | `60` | How often to poll each terminal. Clamped to [15, 600]. |
| `cooldownMin` | `5` | Minimum gap between recovery fires for the same agent + same error. Clamped to [1, 60]. |
| `escalateAfter` | `3` | After N consecutive fires without the error clearing, stop nudging and send a macOS desktop notification instead. Clamped to [1, 20]. |
| `recoveryMessage` | `"check messages and continue with your current assignment"` | Exact text typed into the stuck terminal. |

Audit log at `~/.claudelink/recovery-watcher.log` — every detection, fire, suppression, and escalation is recorded with the matched pattern and signature.

#### How false positives are avoided

Two-part guard built into the pattern matcher:

1. **Context-aware patterns.** Patterns require an `API Error:`, `Error:`, or `OpenAI API error:` prefix on the same line as the rate-limit/overload keyword. Bare words alone don't match — so agents merely *discussing* rate-limiting in conversation don't trigger false fires.
2. **Position filter.** The matched text must occur within the last 400 characters of the captured scrollback. Real CLI errors that paused execution sit at the bottom of the visible buffer, just above the prompt cursor. If the error string is buried mid-conversation with prose continuing after it, the match is rejected as "talked about, not actually happening."

The two guards together kill the noise: the watcher fires on real stuck agents, stays silent on agents that simply *mention* the topic.

### Per-agent opt-out

Two ways to silence an agent:

1. **At registration** — `autonomousReply: false` for terminals that should receive but never auto-process. Useful as a default for advisor / strategy terminals.
2. **Live from the Command Center** — flip the **Auto-reply** column checkbox. Applies on the next scheduler tick. Lifetime: holds until that agent re-registers (close + reopen the CLI in that terminal).

When opted out: the Stop hook still reads the inbox (so messages don't pile up) but never emits a continuation, and the auto-nudge scheduler skips that agent at the SQL filter — no keystroke is sent.

### Per-message opt-out

Send with `expectsReply: false` for FYI / informational pings. The recipient still gets woken on the next scheduler tick to read it; it just isn't asked to reply.

### Desktop notifications

The Command Center fires a macOS desktop notification (via `osascript display notification`, no Accessibility permission needed) for every new message that lands in any agent's inbox — including agents with `autonomousReply: false`. Multiple messages in the same 2-second poll window collapse into one summary notification. Off-switch: `CLAUDELINK_NOTIFY=off`.

### Debug knobs

- `CLAUDELINK_HOOK_TTY=/dev/ttysNNN` — override TTY auto-detection (testing, CI)
- `CLAUDELINK_HOOK_STRICT=1` — surface hook errors to stderr instead of swallowing them
- `CLAUDELINK_NOTIFY=off` — disable desktop notifications

---

## Autonomous mode setup

By default, you'd have to tell every agent *"check my inbox"* manually every time. That defeats the purpose. Autonomous mode is installed automatically when you run `claudelink init` — it writes the right project-instructions file for whichever CLIs you flagged:

| Flag | File written (project) | File written (`--global`) |
|---|---|---|
| `--claude` | `./CLAUDE.md` | `~/.claude/CLAUDE.md` |
| `--codex` | `./AGENTS.md` | `~/.codex/AGENTS.md` |
| `--gemini` | `./GEMINI.md` | `~/.gemini/GEMINI.md` |
| `--goose` | `./.goosehints` | `~/.config/goose/.goosehints` |

If the file already exists, the ClaudeLink instructions are appended without overwriting your existing content. Running init multiple times is safe — there's a marker check, no duplication.

### What it teaches the agent

Every instruction file (CLAUDE.md / AGENTS.md / GEMINI.md / .goosehints) tells the agent to:

- **Check inbox automatically** before and after every task
- **Send updates proactively** to other agents when work is completed
- **Respond to messages immediately** without waiting for you to say "check inbox"
- **Post to the bulletin board** when making decisions that affect the project

### Without vs with autonomous mode

```diff
- Without:
- You: Fix the bug in auth.ts
- Claude: (fixes the bug)
- You: Now check your inbox
- Claude: You have 1 message from the reviewer...
- You: Send the reviewer an update
- Claude: Message sent.

+ With autonomous mode:
+ You: Fix the bug in auth.ts
+ Claude: (checks inbox — sees a tip from the reviewer about the bug)
+        (fixes the bug using the reviewer's guidance)
+        (sends the reviewer: "Fixed it, here's what I changed...")
+        (posts to bulletin: "auth.ts bug fixed")
+        Done. I fixed the token validation bug.
```

One instruction from you. All the communication happens automatically.

---

## Use cases

### 🔍 Code review pipeline
- **Reviewer** scans diffs, sends findings to developer
- **Developer** receives feedback, implements fixes, notifies reviewer when ready

### 🧪 Test-driven development
- **Developer** writes implementation
- **Tester** runs tests, reports failures back to developer

### 🏛️ Full team simulation
- **Architect** posts design decisions to bulletin board
- **Developer** implements features, asks architect for clarification
- **Reviewer** reviews code, sends feedback to developer
- **Ops** monitors build pipeline, broadcasts deployment status

### ⚡ Parallel feature development
- **dev-auth** working on authentication
- **dev-api** working on API endpoints
- Both coordinate to avoid conflicts and share interface contracts

### 🌐 Long-running research swarm
- **planner** breaks the question into sub-tasks
- **researchers** (3–4 agents) tackle independent slices
- **synthesizer** consolidates findings into a single report
- All running while you do something else; auto-nudge keeps them moving

---

## Configuration

ClaudeLink stores its database at `~/.claudelink/nexus.db`. The path is fixed so every agent across every project (and across all four supported CLIs) converges on the same hub.

### Configuration files (per CLI)

Each CLI has its own MCP config file format. ClaudeLink writes the right one for whichever flag you pass to `claudelink init`:

| CLI | Config file | Schema |
|---|---|---|
| Claude Code | `.mcp.json` (project) / `~/.claude.json` (global) | project: `"command": "claudelink-server"`; global: `"command": "<path to node>", "args": ["<path to claudelink>/bin/server.js"]` |
| Codex CLI | `~/.codex/config.toml` | `[mcp_servers.claudelink]` with `command = "<path to node>"` and `args = ["<path to claudelink>/bin/server.js"]` |
| Gemini CLI | `.gemini/settings.json` (project) / `~/.gemini/settings.json` (global) | project: `"command": "claudelink-server"`; global: Node path plus `args` with the server script, as for Claude Code |
| Goose | `~/.config/goose/config.yaml` | `extensions: { claudelink: { cmd: "<path to node>", args: ["<path to claudelink>/bin/server.js"], type: stdio, ... } }` |

---

## Architecture details

### Why SQLite?
- Zero configuration — single file, no server to run
- WAL mode handles concurrent readers and writers safely
- Survives process crashes — no data loss
- Portable across macOS, Linux, and Windows

### Message flow
1. Agent A calls `send(to="developer", message="...")`
2. MCP Server A writes a row to the `messages` table
3. Auto-nudge scheduler (or Stop hook) wakes Agent B
4. MCP Server B reads unread rows and marks them read atomically (`UPDATE...RETURNING`)
5. Agent B receives the message and acts

### Agent lifecycle
- Agents register with a `role`, `pid`, `tty`, and `terminal_app` (auto-detected)
- Heartbeat updates `last_seen` every 30 seconds
- Dead processes (checked via `kill -0 pid`) auto-pruned at next listing
- No manual cleanup needed; the Command Center exposes a one-click **Heal orphans** for tail rows

---

## FAQ

### ClaudeLink won't connect, or the server exits right after starting

Run `claudelink doctor` first. It checks Node, the SQLite addon, each AI client's ClaudeLink entry and the hooks, and says what to fix. The usual causes:

1. **The SQLite addon was never built.** npm 12 (and npm 11.19 or later in some setups) skips install scripts unless you allow them. The server log says so and prints the fix. Reinstall with `npm install -g claudelink --allow-scripts=better-sqlite3`, then reconnect the server in your client (in Claude Code: `/mcp`, select **claudelink**, **Reconnect**).
2. **You switched Node versions.** With nvm, each Node version has its own global packages, so the new one may have no ClaudeLink at all. Run the install command under the new version.
3. **An older copy is being found first.** `which -a claudelink-server` lists every copy on your `PATH`. Remove any you don't want with `npm uninstall -g claudelink` run under that copy's npm.
4. **`ENOENT: Executable not found in $PATH: claudelink-server`** (or `env: node: No such file or directory`). Your AI client was started from a terminal that was opened before Node was installed, so that terminal has no `node` on its `PATH`. Open a new terminal window or tab and start the client there (restarting the client in the old tab is not enough), or run `source ~/.zshrc` in the old one. To make it work from any terminal, run `claudelink init --global` and `claudelink install-hooks --global` again with this version: they now record the full path of Node.

Check what is installed with `npm ls -g claudelink`.

### I see "UserPromptSubmit hook [… cc-status] timed out after 5s" with many agents running

This warning is not from ClaudeLink. It comes from **iTerm2's own Claude Code integration** (iTerm2 > Install Claude Code Integration), which adds a `cc-status` hook to ten Claude Code events in `~/.claude/settings.json`, including `PreToolUse` and `PostToolUse`. Those fire on every tool call in every session. With many busy agents, iTerm2 can fall behind and the hook misses its 5-second limit. Because the machine is then overloaded, other hooks (ClaudeLink's included) may time out in the same second.

It is harmless: Claude Code still runs your prompt, and only iTerm2's status-indicator update is dropped. If it bothers you, remove the integration:

1. In iTerm2, choose **iTerm2 > Uninstall Claude Code Integration…** and confirm.
2. iTerm2's uninstaller may report that some hook commands "mention cc-status but also run other programs" and leave them in place. If so, open `~/.claude/settings.json` and delete every hook whose command contains `cc-status`. Back the file up first, and leave your other hooks alone. In `settings.json`, the commands look like this:

   ```
   IFS= read -r -t 2 L; printf '%s' "$L" | ~/.config/iterm2/cc-status
   ```

3. Restart any Claude Code sessions that are already open, since they keep the old hooks until they restart.
4. If iTerm2 later offers to enable the Claude Code integration, decline. To bring it back, use **iTerm2 > Install Claude Code Integration**.

You lose iTerm2's Claude-specific tab indicators. ClaudeLink's auto-nudge and auto-compact don't depend on them.

### Wait, does `claudelink init` start any of the CLIs?

**No.** `claudelink init` is a one-time setup command. It writes the appropriate config file (`.mcp.json`, `~/.codex/config.toml`, `~/.gemini/settings.json`, `~/.config/goose/config.yaml`) telling each CLI to connect to ClaudeLink on startup. After that, you never need to run it again — your daily workflow is whatever you'd normally do:

```bash
claude                                              # Claude Code
codex                                               # Codex CLI
gemini                                              # Gemini CLI
goose session                                       # Goose
claude --allowedTools "mcp__claudelink__*"          # Claude with auto-approve for ClaudeLink tools
```

Each CLI reads its own config on startup, sees ClaudeLink is configured, connects automatically. The tools just appear.

### How do I disable ClaudeLink?

You do not need to restart your computer. Pick one:

**Per project:** edit `.mcp.json` and remove the `claudelink` block.
**Globally:** `claude mcp remove --scope user claudelink`
**Reset data only:** `claudelink reset` (keeps config, deletes DB)
**Full uninstall:**
```bash
claude mcp remove --scope user claudelink
npm uninstall -g claudelink
rm -rf ~/.claudelink
```

### Can I temporarily disable it without deleting anything?

Yes — set `"disabled": true` in the `.mcp.json` block:

```json
{
  "mcpServers": {
    "claudelink": {
      "type": "stdio",
      "command": "claudelink-server",
      "disabled": true
    }
  }
}
```

### Will agents talk to each other across machines?

**Designed and approved for v1.2.** Hub-and-spoke architecture (one laptop owns the SQLite DB and a `/api/v1/` HTTP API; the other runs a small spoke daemon that polls the hub and dispatches local keystrokes). Bearer-token auth, LAN-bound by default. Full design doc at [`docs/multi-machine-design.md`](docs/multi-machine-design.md). Build is queued behind smoke testing of v1.3.

### Can I add another MCP-compatible CLI that isn't on the supported list yet?

Yes. Manual route: point the CLI's MCP config at `claudelink-server` (each CLI has its own config file format), and add a copy of [the AGENTS.md template](docs/) to the project. The MCP layer doesn't care which CLI is on the other end.

If you'd like a one-command `--<your-cli>` flag, [open an issue](https://github.com/jaysidd/claudelink/issues) with the CLI name and the path to its MCP config file format. Adding a flag is roughly an hour of work.

### Does this work on Windows?

Messaging works on any platform with Node 20+. The auto-nudge scheduler currently dispatches to tmux and iTerm2 only; on Windows you'd run inside WSL + tmux for the full autonomous loop (untested).

---

## Contributing

This is open source. Contributions welcome.

```bash
git clone https://github.com/jaysidd/claudelink.git
cd claudelink
npm install
npm run build
node dist/index.js          # run MCP server directly
node dist/cli.js status     # exercise CLI
```

### Roadmap

- **v1.2 — Multi-machine hub/spoke** *(designed and approved, build queued)* — see [`docs/multi-machine-design.md`](docs/multi-machine-design.md)
- **More CLI integrations** — Cursor CLI, Amazon Q Developer CLI, opencode, Cline, Continue.dev. PRs welcome; the pattern is small and repeatable.
- **Channels / topics** — named buses for topic-based collaboration
- **Message search & history** — query past messages, not just unread
- **Structured payloads** — file paths, code snippets, diffs as first-class types
- **Priority interrupts** — break the recipient's current turn for high-priority pings
- **Agent templates** — pre-built role configs for common workflows
- **Webhooks** — push agent activity to external services
- **Encryption at rest**

If you ship one of these, send a PR. If you ship something we didn't think of, send it anyway.

---

## License

MIT — see [LICENSE](LICENSE).

---

Built by [Jay Siddiqi](https://github.com/jaysidd). MIT licensed, built in the open, no telemetry, no cloud.

If ClaudeLink helps your workflow, **star the repo** and share it with someone running multiple AI coding agents — discoverability is everything for an open-source project, and a single coordinated mesh of Claude + Codex + Gemini + Goose really is a different category of tool than any single CLI on its own.

Bug reports, feature requests, and PRs welcome at [github.com/jaysidd/claudelink/issues](https://github.com/jaysidd/claudelink/issues).

Want to get in touch? Email [info@claudelink.ai](mailto:info@claudelink.ai).

---

### Keywords

claudelink, claude link, claude code, codex cli, openai codex, gemini cli, google gemini cli, goose cli, block goose, mcp server, model context protocol, multi-model ai agents, multi-cli agents, mix claude codex gemini, heterogeneous ai swarm, claude code mcp, codex cli mcp, gemini cli mcp, goose mcp extension, multi-agent communication, agent-to-agent messaging, autonomous ai agents, autonomous coding agents, ai swarm, multi-agent system, agent message bus, agent mesh, ai agent hub, collaborative ai agents, claude code multi-agent, codex cli multi-agent, gemini cli multi-agent, claude code automation, claude code command center, ai command center, sqlite mcp, iterm2 ai, tmux ai, terminal ai agents, agent communication protocol, ai pair programming, ai code review, multi-agent workflow, agent orchestration, autonomous developer agents, ai dev productivity, 5x developer, local-first ai, no-cloud ai, on-machine ai, open-source multi-agent, mcp ecosystem, mcp interoperability, claude code plugin, codex cli plugin, mcp tools.
