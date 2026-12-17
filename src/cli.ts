#!/usr/bin/env node

import fs from "fs";
import path from "path";
import os from "os";
import {
  QUOTA_PATH,
  PROXY_LOCK_PATH,
  quotaFreshness,
  DEFAULT_PROXY_PORT,
  removeLockIfOwned,
  type QuotaRecord,
} from "./usage-proxy.js";
import {
  defaultSupervisorEnv,
  supervisionSupported,
  agentState,
  agentInstalled,
  agentPathProblem,
  agentPlistPath,
  installAgent,
  removeAgent,
  parseAgentProgram,
  stableNodePath,
  lastStartFailure,
  type SupervisorEnv,
} from "./proxy-supervisor.js";

import {
  serverLaunch,
  hookCommand,
  isOurHookCommand,
  commandLine,
  upsertHook,
  rewriteCodexToml,
  isReplaceableClaudeEntry,
  sameLaunch,
} from "./launch-paths.js";

// The user-scope MCP server entry Claude Code keeps in ~/.claude.json.
function readClaudeUserServer(): any {
  try {
    const d = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".claude.json"), "utf-8"));
    return d?.mcpServers?.claudelink ?? null;
  } catch {
    return null;
  }
}

const NEXUS_DIR = path.join(os.homedir(), ".claudelink");

const MCP_SERVER_CONFIG = {
  type: "stdio" as const,
  command: "claudelink-server",
};

const CLAUDE_MD_CONTENT = `
## ClaudeLink - Autonomous Agent Communication

You are part of a multi-agent team. Other agents may be running in separate terminals and can send you messages at any time via ClaudeLink.

### Automatic Inbox Checking

- **BEFORE starting any task**: Check your inbox using \`read_inbox\` first
- **AFTER completing any task**: Check your inbox again using \`read_inbox\`
- If you receive a message, acknowledge it and act on it before moving on
- If a message requires you to change your current work, do so immediately
- If a message is from another agent asking for information, respond using \`send\` before continuing your own work
- High-priority messages take precedence over your current task

### Autonomous Collaboration

- When you finish work that another agent might care about, proactively send them an update
- If you encounter a problem that another agent's role could help with, send them a message
- When you make a decision that affects the project, post it to the bulletin board
- If you're blocked waiting for another agent, say so and check inbox again

### Communication Shortcuts

- **"check response"** or **"check messages"** — Use \`read_inbox\` to check for new messages
- **"ask the [role]"** — Send a message to that role and check inbox for their reply
- **"tell the [role]"** — Send a one-way message to that role
- **"who's online"** — Use \`get_agents\` to list all connected agents
- **"update the board"** — Use \`post_bulletin\` to post a status update
- **"check the board"** — Use \`get_bulletin\` to read the bulletin board

### Token & Context Hygiene

> The fleet-wide token, context, and cost protocol is maintained by the team and is inserted below. Until it lands, follow your project's standing guidance on context length and model choice.

<!-- CLAUDELINK:TOKEN_PROTOCOL — fleet token/context/cost protocol content is inserted here -->
`.trim();

const CLAUDE_MD_MARKER = "## ClaudeLink - Autonomous Agent Communication";

const AGENTS_MD_CONTENT = `
## ClaudeLink - Multi-Agent Coordination

You are part of a multi-agent team. Other agents (Codex CLI, Claude Code, Gemini CLI, Goose, or other MCP-compatible clients) may be running in separate terminals — and possibly on other machines on the local network — and can send you messages at any time via ClaudeLink.

### Inbox discipline

- **Before** starting any task: call \`read_inbox\` to check for messages
- **After** completing any task: call \`read_inbox\` again — new mail may have arrived while you were working
- If a message asks you to change course, do so immediately
- If a message is a question from another agent, reply via \`send\` before continuing your own work
- High-priority messages take precedence

### Proactive collaboration

- When you finish work another agent might care about, call \`send\` to tell them
- If you hit a problem another agent's role could help with, call \`send\` to ask
- For decisions that affect the project, call \`post_bulletin\`
- If you're blocked, say so and check inbox again

### Communication shortcuts

- "check messages" — call \`read_inbox\`
- "ask the [role]" — call \`send\` to that role and check inbox for the reply
- "tell the [role]" — call \`send\` (one-way)
- "who's online" — call \`get_agents\`
- "update the board" — call \`post_bulletin\`
- "check the board" — call \`get_bulletin\`

### Token & context hygiene

> The fleet-wide token, context, and cost protocol is maintained by the team and is inserted below. Until it lands, follow your project's standing guidance on context length and model choice.

<!-- CLAUDELINK:TOKEN_PROTOCOL — fleet token/context/cost protocol content is inserted here -->
`.trim();

const AGENTS_MD_MARKER = "## ClaudeLink - Multi-Agent Coordination";

type Client = "claude" | "codex" | "gemini" | "goose";

function installClaudeMd(scope: "global" | "project") {
  let claudeMdPath: string;

  if (scope === "global") {
    const claudeDir = path.join(os.homedir(), ".claude");
    if (!fs.existsSync(claudeDir)) {
      fs.mkdirSync(claudeDir, { recursive: true });
    }
    claudeMdPath = path.join(claudeDir, "CLAUDE.md");
  } else {
    claudeMdPath = path.join(process.cwd(), "CLAUDE.md");
  }

  // Check if CLAUDE.md exists and already has ClaudeLink content
  if (fs.existsSync(claudeMdPath)) {
    const existing = fs.readFileSync(claudeMdPath, "utf-8");
    if (existing.includes(CLAUDE_MD_MARKER)) {
      console.log(`  CLAUDE.md already has ClaudeLink instructions (${claudeMdPath})`);
      return;
    }
    // Append to existing file
    const separator = existing.endsWith("\n") ? "\n" : "\n\n";
    fs.writeFileSync(claudeMdPath, existing + separator + CLAUDE_MD_CONTENT + "\n");
    console.log(`  Added ClaudeLink instructions to existing ${claudeMdPath}`);
  } else {
    // Create new file
    fs.writeFileSync(claudeMdPath, "# Global Instructions\n\n" + CLAUDE_MD_CONTENT + "\n");
    console.log(`  Created ${claudeMdPath} with ClaudeLink instructions`);
  }
}

function installAgentsMd(scope: "global" | "project") {
  let agentsMdPath: string;

  if (scope === "global") {
    const codexDir = path.join(os.homedir(), ".codex");
    if (!fs.existsSync(codexDir)) {
      fs.mkdirSync(codexDir, { recursive: true });
    }
    agentsMdPath = path.join(codexDir, "AGENTS.md");
  } else {
    agentsMdPath = path.join(process.cwd(), "AGENTS.md");
  }

  if (fs.existsSync(agentsMdPath)) {
    const existing = fs.readFileSync(agentsMdPath, "utf-8");
    if (existing.includes(AGENTS_MD_MARKER)) {
      console.log(`  AGENTS.md already has ClaudeLink instructions (${agentsMdPath})`);
      return;
    }
    const separator = existing.endsWith("\n") ? "\n" : "\n\n";
    fs.writeFileSync(agentsMdPath, existing + separator + AGENTS_MD_CONTENT + "\n");
    console.log(`  Added ClaudeLink instructions to existing ${agentsMdPath}`);
  } else {
    const header = scope === "global" ? "# Global Codex Instructions\n\n" : "# Project Agent Instructions\n\n";
    fs.writeFileSync(agentsMdPath, header + AGENTS_MD_CONTENT + "\n");
    console.log(`  Created ${agentsMdPath} with ClaudeLink instructions`);
  }
}

function addCodexMcp(scope: "global" | "project"): boolean {
  if (scope === "global") {
    const { execFileSync } = require("child_process");
    const launch = serverLaunch();
    // An existing entry is edited in place: `codex mcp remove` would also drop
    // the user's per-tool settings under [mcp_servers.claudelink.tools.*].
    const tomlPath = path.join(os.homedir(), ".codex", "config.toml");
    if (fs.existsSync(tomlPath)) {
      const before = fs.readFileSync(tomlPath, "utf-8");
      const r = rewriteCodexToml(before, launch);
      if (r && "refused" in r) {
        console.log(`
  ${tomlPath} was left unchanged: ${r.refused}.
  To start ClaudeLink with this Node, set these two lines in its
  [mcp_servers.claudelink] table yourself:

    command = ${JSON.stringify(launch.command)}
    args = [${launch.args.map((a) => JSON.stringify(a)).join(", ")}]
`);
        return false;
      }
      if (r) {
        if (!r.changed) {
          console.log(`  ${tomlPath} already starts ClaudeLink with this Node`);
          return true;
        }
        // Write through a link (dotfiles setups) and keep the file's mode:
        // config.toml can hold tokens and may be private to the user.
        const target = fs.realpathSync(tomlPath);
        const mode = fs.statSync(target).mode & 0o777;
        const backup = `${tomlPath}.bak-${Date.now()}`;
        fs.copyFileSync(target, backup);
        fs.chmodSync(backup, mode);
        const tmp = target + ".tmp";
        fs.writeFileSync(tmp, r.text, { mode });
        fs.chmodSync(tmp, mode);
        fs.renameSync(tmp, target);
        console.log(`  Updated the claudelink command in ${tomlPath} (backup: ${backup})`);
        return true;
      }
    }
    try {
      execFileSync("codex", ["mcp", "add", "claudelink", "--", launch.command, ...launch.args], {
        stdio: "inherit",
      });
      return true;
    } catch {
      console.log(`
  Could not run "codex mcp add" automatically (is Codex CLI installed and on PATH?).

  Add this block to ~/.codex/config.toml manually (create the file if needed):

    [mcp_servers.claudelink]
    command = ${JSON.stringify(launch.command)}
    args = [${launch.args.map((a) => JSON.stringify(a)).join(", ")}]
      `);
      return false;
    }
  } else {
    console.log(`
  For Codex CLI, add this to ~/.codex/config.toml (or .codex/config.toml in
  this project for project-scoped config — Codex requires the project to be
  trusted for project scope):

    [mcp_servers.claudelink]
    command = "claudelink-server"

  Or run:
    codex mcp add claudelink -- claudelink-server
    `);
    return true;
  }
}

function installGeminiMd(scope: "global" | "project") {
  let geminiMdPath: string;

  if (scope === "global") {
    const geminiDir = path.join(os.homedir(), ".gemini");
    if (!fs.existsSync(geminiDir)) {
      fs.mkdirSync(geminiDir, { recursive: true });
    }
    geminiMdPath = path.join(geminiDir, "GEMINI.md");
  } else {
    geminiMdPath = path.join(process.cwd(), "GEMINI.md");
  }

  if (fs.existsSync(geminiMdPath)) {
    const existing = fs.readFileSync(geminiMdPath, "utf-8");
    if (existing.includes(AGENTS_MD_MARKER)) {
      console.log(`  GEMINI.md already has ClaudeLink instructions (${geminiMdPath})`);
      return;
    }
    const separator = existing.endsWith("\n") ? "\n" : "\n\n";
    fs.writeFileSync(geminiMdPath, existing + separator + AGENTS_MD_CONTENT + "\n");
    console.log(`  Added ClaudeLink instructions to existing ${geminiMdPath}`);
  } else {
    const header = scope === "global" ? "# Global Gemini Instructions\n\n" : "# Project Agent Instructions\n\n";
    fs.writeFileSync(geminiMdPath, header + AGENTS_MD_CONTENT + "\n");
    console.log(`  Created ${geminiMdPath} with ClaudeLink instructions`);
  }
}

function addGeminiMcp(scope: "global" | "project"): boolean {
  let geminiDir: string;
  if (scope === "global") {
    geminiDir = path.join(os.homedir(), ".gemini");
  } else {
    geminiDir = path.join(process.cwd(), ".gemini");
  }
  if (!fs.existsSync(geminiDir)) {
    fs.mkdirSync(geminiDir, { recursive: true });
  }
  const settingsPath = path.join(geminiDir, "settings.json");
  // Global config names Node and the script by absolute path (works even when
  // Gemini was started from a terminal without Node on PATH). A project file
  // may be shared, so it keeps the bare command.
  const geminiEntry =
    scope === "global" ? { command: serverLaunch().command, args: serverLaunch().args } : { command: "claudelink-server" };

  let settings: any = {};
  if (fs.existsSync(settingsPath)) {
    try {
      settings = JSON.parse(fs.readFileSync(settingsPath, "utf-8"));
    } catch {
      console.log(`  Warning: could not parse ${settingsPath} — leaving file alone, paste this manually:`);
      console.log(`    "mcpServers": { "claudelink": ${JSON.stringify(geminiEntry)} }`);
      return false;
    }
  }
  if (!settings.mcpServers) settings.mcpServers = {};
  settings.mcpServers["claudelink"] = geminiEntry;

  const tmp = settingsPath + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(settings, null, 2) + "\n");
  fs.renameSync(tmp, settingsPath);
  console.log(`  Updated ${settingsPath} (added mcpServers.claudelink)`);
  return true;
}

function installGooseHints(scope: "global" | "project") {
  let hintsPath: string;

  if (scope === "global") {
    const gooseConfigDir = path.join(os.homedir(), ".config", "goose");
    if (!fs.existsSync(gooseConfigDir)) {
      fs.mkdirSync(gooseConfigDir, { recursive: true });
    }
    hintsPath = path.join(gooseConfigDir, ".goosehints");
  } else {
    hintsPath = path.join(process.cwd(), ".goosehints");
  }

  if (fs.existsSync(hintsPath)) {
    const existing = fs.readFileSync(hintsPath, "utf-8");
    if (existing.includes(AGENTS_MD_MARKER)) {
      console.log(`  .goosehints already has ClaudeLink instructions (${hintsPath})`);
      return;
    }
    const separator = existing.endsWith("\n") ? "\n" : "\n\n";
    fs.writeFileSync(hintsPath, existing + separator + AGENTS_MD_CONTENT + "\n");
    console.log(`  Added ClaudeLink instructions to existing ${hintsPath}`);
  } else {
    fs.writeFileSync(hintsPath, AGENTS_MD_CONTENT + "\n");
    console.log(`  Created ${hintsPath} with ClaudeLink instructions`);
  }
}

function gooseExtensionLines(indent: string): string {
  const launch = serverLaunch();
  return [
    `claudelink:`,
    `  name: ClaudeLink`,
    `  cmd: ${JSON.stringify(launch.command)}`,
    `  args: [${launch.args.map((a) => JSON.stringify(a)).join(", ")}]`,
    `  enabled: true`,
    `  type: stdio`,
    `  timeout: 300`,
  ]
    .map((l) => indent + l)
    .join("\n");
}

function addGooseMcp(_scope: "global" | "project"): boolean {
  // Goose uses a global config file at ~/.config/goose/config.yaml.
  // Project-level extensions are not supported by Goose, so scope is ignored.
  const gooseConfigDir = path.join(os.homedir(), ".config", "goose");
  const configPath = path.join(gooseConfigDir, "config.yaml");

  if (!fs.existsSync(configPath)) {
    if (!fs.existsSync(gooseConfigDir)) {
      fs.mkdirSync(gooseConfigDir, { recursive: true });
    }
    fs.writeFileSync(configPath, "extensions:\n" + gooseExtensionLines("  ") + "\n");
    console.log(`  Created ${configPath} with claudelink extension`);
    return true;
  }

  const existing = fs.readFileSync(configPath, "utf-8");
  const launch = serverLaunch();
  const hasEntry =
    existing.includes("claudelink:") &&
    (existing.includes("claudelink-server") || /claudelink[^\\/\n]*[\\/]bin[\\/]server\.js/i.test(existing));
  // Goose may re-save the file with the values unquoted.
  const mentions = (v: string) => existing.includes(JSON.stringify(v)) || existing.split("\n").some((l) => l.includes(v));
  if (hasEntry && mentions(launch.command) && mentions(launch.args[0])) {
    console.log(`  ${configPath} already starts ClaudeLink with this Node`);
    return true;
  }
  if (hasEntry) {
    // Not edited without a YAML parser; say exactly what to change.
    console.log(`
  ${configPath} has a claudelink extension that does not start ClaudeLink
  with this Node. Set these two lines in it:

    cmd: ${JSON.stringify(launch.command)}
    args: [${launch.args.map((a) => JSON.stringify(a)).join(", ")}]
`);
    return false;
  }

  // File exists but no claudelink extension. Don't risk corrupting valid YAML
  // without a parser — print the snippet for the user to paste safely.
  console.log(`
  ${configPath} already exists. To add ClaudeLink, paste this under your
  existing 'extensions:' section (or at the top of the file if there isn't
  one yet):

${gooseExtensionLines("    ")}

  Or run \`goose configure\` and select Add Extension > Command-line Extension
  with name "claudelink" and command: ${commandLine(serverLaunch().command, serverLaunch().args)}
    `);
  return false;
}

function printBanner() {
  console.log(`
    ╔═══════════════════════════════════════════╗
    ║            C L A U D E  L I N K           ║
    ║   The hub where your AI agents connect.   ║
    ╚═══════════════════════════════════════════╝
  `);
}

function initProject(clients: Client[]) {
  const cwd = process.cwd();
  const mcpJsonPath = path.join(cwd, ".mcp.json");

  const real = (p: string) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  if (real(cwd) === real(os.homedir())) {
    console.log(`  Note: you are in your home folder. A project setup here only applies
  to Claude Code sessions started in this exact folder. To set up ClaudeLink
  for every project, run:  claudelink init --global
`);
  }

  // Create ~/.claudelink directory (always)
  if (!fs.existsSync(NEXUS_DIR)) {
    fs.mkdirSync(NEXUS_DIR, { recursive: true });
    console.log(`  Created ${NEXUS_DIR}/`);
  }

  if (clients.includes("claude")) {
    // Read or create .mcp.json
    let mcpConfig: any = { mcpServers: {} };

    if (fs.existsSync(mcpJsonPath)) {
      try {
        const content = fs.readFileSync(mcpJsonPath, "utf-8");
        mcpConfig = JSON.parse(content);
        if (!mcpConfig || typeof mcpConfig !== "object" || Array.isArray(mcpConfig)) {
          throw new Error("top level is not an object");
        }
        if (!mcpConfig.mcpServers) {
          mcpConfig.mcpServers = {};
        }
        console.log(`  Found existing .mcp.json`);
      } catch (e: any) {
        // Never replace a file we cannot read: it may list other MCP servers.
        console.log(`  Could not parse ${mcpJsonPath}: ${e?.message ?? e}
  Refusing to overwrite it. Fix the JSON by hand, or add this entry to its
  "mcpServers" object, then run claudelink init again:

    "claudelink": { "type": "stdio", "command": "claudelink-server" }
`);
        process.exitCode = 1;
        return;
      }
    }

    mcpConfig.mcpServers["claudelink"] = MCP_SERVER_CONFIG;
    fs.writeFileSync(mcpJsonPath, JSON.stringify(mcpConfig, null, 2) + "\n");
    console.log(`  Updated ${mcpJsonPath}`);

    installClaudeMd("project");
  }

  if (clients.includes("codex")) {
    addCodexMcp("project");
    installAgentsMd("project");
  }

  if (clients.includes("gemini")) {
    addGeminiMcp("project");
    installGeminiMd("project");
  }

  if (clients.includes("goose")) {
    addGooseMcp("project");
    installGooseHints("project");
  }

  const lines: string[] = ["", "  ClaudeLink is ready!", "", "  What was set up:"];
  if (clients.includes("claude")) {
    lines.push("    - .mcp.json: MCP server config for Claude Code");
    lines.push("    - CLAUDE.md: autonomous-mode instructions for Claude Code");
  }
  if (clients.includes("codex")) {
    lines.push("    - AGENTS.md: multi-agent instructions for Codex CLI");
    lines.push("    - Codex MCP config snippet printed above");
  }
  if (clients.includes("gemini")) {
    lines.push("    - .gemini/settings.json: MCP server config for Gemini CLI");
    lines.push("    - GEMINI.md: multi-agent instructions for Gemini CLI");
  }
  if (clients.includes("goose")) {
    lines.push("    - ~/.config/goose/config.yaml: Goose extension (or snippet printed above)");
    lines.push("    - .goosehints: multi-agent instructions for Goose");
  }
  lines.push("");
  lines.push("  Next steps:");
  lines.push("    - Open a NEW terminal window or tab before starting your AI client.");
  lines.push("      A terminal opened before Node was installed (for example with nvm)");
  lines.push("      cannot find claudelink-server, and restarting the client there is not enough.");
  if (clients.includes("claude")) {
    lines.push("    - Start Claude Code in that new terminal; tell it 'register as a developer'");
  }
  if (clients.includes("codex")) {
    lines.push("    - Restart Codex CLI in your terminals; it will pick up AGENTS.md and the MCP server");
  }
  if (clients.includes("gemini")) {
    lines.push("    - Restart Gemini CLI in your terminals; it will pick up GEMINI.md and the MCP server");
  }
  if (clients.includes("goose")) {
    lines.push("    - Restart Goose in your terminals; it will load the claudelink extension");
  }
  lines.push("");
  lines.push(`  Data stored in: ${NEXUS_DIR}/nexus.db`);
  console.log(lines.join("\n") + "\n");
}

// Registers ClaudeLink as a user-scope server in Claude Code. An entry that
// ClaudeLink wrote earlier (bare command, or an older Node path) is replaced;
// an entry the user customized is left alone with instructions printed.
function registerClaudeGlobal(): boolean {
  const { execFileSync } = require("child_process");
  const launch = serverLaunch();
  const manual = `claude mcp add --scope user claudelink -- ${commandLine(launch.command, launch.args)}`;
  const existing = readClaudeUserServer();
  if (existing && sameLaunch(existing, launch)) {
    console.log("  Claude Code already starts ClaudeLink with this Node");
    return true;
  }
  if (existing && !isReplaceableClaudeEntry(existing)) {
    console.log(`
  Claude Code already has a customized "claudelink" server entry; leaving it as is.
  To use this Node and ClaudeLink, replace it with:

    claude mcp remove --scope user claudelink
    ${manual}
`);
    return false;
  }
  try {
    if (existing) {
      execFileSync("claude", ["mcp", "remove", "--scope", "user", "claudelink"], { stdio: "ignore" });
    }
    execFileSync(
      "claude",
      ["mcp", "add", "--scope", "user", "claudelink", "--", launch.command, ...launch.args],
      { stdio: "inherit" }
    );
    return true;
  } catch {
    console.log(`
  Could not run "claude mcp add" automatically.

  Run this command manually to add ClaudeLink globally for Claude Code:

    ${manual}
      `);
    return false;
  }
}

function initGlobal(clients: Client[]) {
  // Create ~/.claudelink directory (always)
  if (!fs.existsSync(NEXUS_DIR)) {
    fs.mkdirSync(NEXUS_DIR, { recursive: true });
    console.log(`  Created ${NEXUS_DIR}/`);
  }

  let claudeMcpOk = false;
  let codexMcpOk = false;

  if (clients.includes("claude")) {
    claudeMcpOk = registerClaudeGlobal();
    installClaudeMd("global");
  }

  if (clients.includes("codex")) {
    codexMcpOk = addCodexMcp("global");
    installAgentsMd("global");
  }

  let geminiMcpOk = false;
  if (clients.includes("gemini")) {
    geminiMcpOk = addGeminiMcp("global");
    installGeminiMd("global");
  }

  let gooseMcpOk = false;
  if (clients.includes("goose")) {
    gooseMcpOk = addGooseMcp("global");
    installGooseHints("global");
  }

  const lines: string[] = ["", "  ClaudeLink is ready (global install)!", "", "  What was set up:"];
  if (clients.includes("claude")) {
    lines.push(`    - Claude Code MCP: ${claudeMcpOk ? "registered globally" : "manual step printed above"}`);
    lines.push("    - ~/.claude/CLAUDE.md: autonomous-mode instructions");
  }
  if (clients.includes("codex")) {
    lines.push(`    - Codex CLI MCP: ${codexMcpOk ? "registered globally" : "manual step printed above"}`);
    lines.push("    - ~/.codex/AGENTS.md: multi-agent instructions");
  }
  if (clients.includes("gemini")) {
    lines.push(`    - Gemini CLI MCP: ${geminiMcpOk ? "registered globally in ~/.gemini/settings.json" : "manual step printed above"}`);
    lines.push("    - ~/.gemini/GEMINI.md: multi-agent instructions");
  }
  if (clients.includes("goose")) {
    lines.push(`    - Goose extension: ${gooseMcpOk ? "registered globally in ~/.config/goose/config.yaml" : "manual step printed above"}`);
    lines.push("    - ~/.config/goose/.goosehints: multi-agent instructions");
  }
  lines.push("");
  lines.push(`  Started with: ${process.execPath}`);
  lines.push("  If you switch Node versions later (for example with nvm), run");
  lines.push("  claudelink init --global again under the new version. `claudelink doctor` checks this.");
  lines.push("");
  lines.push("  Next: open a NEW terminal window or tab, then start your AI client.");
  lines.push("");
  lines.push(`  Data stored in: ${NEXUS_DIR}/nexus.db`);
  console.log(lines.join("\n") + "\n");
}

function showHelp() {
  console.log(`
  Usage: claudelink <command>

  Commands:
    init [client flags]        Set up ClaudeLink in this project for one or more clients
    init --global [...]        Same, but install globally for the chosen clients

  Client flags (combine as needed; default is --claude):
    --claude                   Claude Code (.mcp.json + CLAUDE.md)
    --codex                    OpenAI Codex CLI (~/.codex/config.toml + AGENTS.md)
    --gemini                   Google Gemini CLI (~/.gemini/settings.json + GEMINI.md)
    --goose                    Block Goose (~/.config/goose/config.yaml + .goosehints)
    --both                     Shortcut for --claude --codex
    --all                      Shortcut for all four supported clients

  Examples:
    claudelink init                       Claude Code in current project
    claudelink init --gemini              Gemini CLI in current project
    claudelink init --codex --gemini      Codex + Gemini in current project
    claudelink init --all --global        All four clients, globally

    status                     Show registered agents and their status
    doctor                     Check that your AI clients and hooks can start ClaudeLink
    ui                         Launch the Command Center UI in your browser
    ui --stop                  Stop the Command Center UI
    install-hooks              Install Stop + UserPromptSubmit hooks for autonomous replies (project)
    install-hooks --global     Install hooks in ~/.claude/settings.json (all projects)
    install-hooks --uninstall  Remove ClaudeLink hooks from the chosen scope
    usage [--on|--off]         Personal, local-only subscription usage meter.
                               --on starts a transparent localhost proxy that
                               reads your Pro/Max session + weekly limits off
                               your own Claude Code traffic (opt-in; forwards
                               your auth token untouched, never logs it). No
                               args shows current status. See the Command
                               Center for the live tile.
    reset                      Clear all messages and agent registrations
    restore                    Preview which iTerm2 pane each agent would be
                               resumed in after a restart. Read-only: types
                               nothing.
    restore --go [--only "A,B"] [--allow-medium] [--batch N] [--plain]
                               Resume each matched agent: types the resume
                               command into panes that sit at a shell prompt,
                               then asks each to register. Busy panes and
                               uncertain matches are skipped. Starts N
                               terminals at a time (default 3). Safe to run
                               again: resumed panes are skipped.
    prompt-clear [--agent X]   Emit a paste-ready "your context is high" prompt
                               with each live agent's current measured numbers
                               interpolated. Pure stdout — no terminal write.
    help                       Show this help message
  `);
}

// --- Hook installation (Path A) ---------------------------------------------
// Idempotently installs the Stop + UserPromptSubmit hooks into the appropriate
// settings.json. Never clobbers existing hook entries: we look for our
// command name and skip if already present. The two hook scripts are
// installed by npm into the same bin directory as `claudelink` itself, so
// resolving an absolute path lets the install survive even if the user's
// shell PATH is different from Claude Code's spawned-process PATH.

const STOP_HOOK_BIN = "claudelink-stop-hook";
const PROMPT_HOOK_BIN = "claudelink-prompt-hook";

// Hook commands name Node and the script by absolute path (see
// launch-paths.ts): an absolute script path alone still needs `node` on PATH.
function resolveHookCommand(name: string): string {
  return hookCommand(name);
}

function settingsPath(scope: "global" | "project"): string {
  return scope === "global"
    ? path.join(os.homedir(), ".claude", "settings.json")
    : path.join(process.cwd(), ".claude", "settings.json");
}

function readSettings(p: string): any {
  if (!fs.existsSync(p)) return {};
  try {
    return JSON.parse(fs.readFileSync(p, "utf-8"));
  } catch (e: any) {
    throw new Error(
      `Could not parse ${p}: ${e.message}. Refusing to overwrite — fix the JSON manually and rerun.`
    );
  }
}

function writeSettingsAtomic(p: string, settings: any): void {
  const dir = path.dirname(p);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const tmp = p + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(settings, null, 2) + "\n");
  fs.renameSync(tmp, p);
}

function removeHookEntries(settings: any, event: string, binName: string): number {
  if (!Array.isArray(settings?.hooks?.[event])) return 0;
  let removed = 0;
  const filtered: any[] = [];
  for (const group of settings.hooks[event]) {
    const remaining = (group?.hooks || []).filter(
      (h: any) => !isOurHookCommand(h?.command, binName)
    );
    if (remaining.length !== (group?.hooks || []).length) {
      removed += (group?.hooks?.length || 0) - remaining.length;
    }
    if (remaining.length > 0) {
      filtered.push({ ...group, hooks: remaining });
    }
  }
  settings.hooks[event] = filtered;
  if (settings.hooks[event].length === 0) delete settings.hooks[event];
  return removed;
}

function installHooks(scope: "global" | "project", uninstall: boolean): void {
  const p = settingsPath(scope);
  let settings: any;
  try {
    settings = readSettings(p);
  } catch (e: any) {
    console.log(`  ${e.message}`);
    return;
  }

  const stopCmd = resolveHookCommand(STOP_HOOK_BIN);
  const promptCmd = resolveHookCommand(PROMPT_HOOK_BIN);

  if (uninstall) {
    const stopRemoved = removeHookEntries(settings, "Stop", STOP_HOOK_BIN);
    const promptRemoved = removeHookEntries(settings, "UserPromptSubmit", PROMPT_HOOK_BIN);
    if (stopRemoved + promptRemoved === 0) {
      console.log(`  No ClaudeLink hooks found in ${p}. Nothing to remove.`);
      return;
    }
    if (settings.hooks && Object.keys(settings.hooks).length === 0) delete settings.hooks;
    writeSettingsAtomic(p, settings);
    console.log(
      `  Removed ${stopRemoved} Stop hook(s) and ${promptRemoved} UserPromptSubmit hook(s) from ${p}.`
    );
    return;
  }

  const stopAction = upsertHook(settings, "Stop", STOP_HOOK_BIN, stopCmd, 10);
  const promptAction = upsertHook(settings, "UserPromptSubmit", PROMPT_HOOK_BIN, promptCmd, 5);

  if (stopAction === "skipped" && promptAction === "skipped") {
    console.log(`  ClaudeLink hooks already installed in ${p}. Nothing to do.`);
    return;
  }

  writeSettingsAtomic(p, settings);
  console.log(`  Updated ${p}:`);
  console.log(`    Stop hook:              ${stopAction} (${stopCmd})`);
  console.log(`    UserPromptSubmit hook:  ${promptAction} (${promptCmd})`);
  console.log(`
  Restart Claude Code in any terminal where you want autonomous replies
  active. The hooks fire on Stop (when an agent finishes a turn) and
  UserPromptSubmit (resets the per-terminal auto-fire counter).

  Tunable env vars:
    CLAUDELINK_HARD_CAP=5    consecutive auto-fires per terminal
    CLAUDELINK_COOLDOWN_S=30 seconds between fires
    CLAUDELINK_CHAIN_CAP=8   parent_id chain depth before excluding msg
    CLAUDELINK_HOOK_STRICT=1 surface hook errors to stderr (dev mode)

  Audit log: ~/.claudelink/auto-fire.log
  `);
}

async function uiCommand(stop: boolean) {
  const { launchUIIfNeeded, stopUI, getUIStatus } = await import("./ui-launcher.js");
  if (stop) {
    const ok = await stopUI();
    console.log(ok ? "  Command Center UI stopped." : "  Command Center UI is not running.");
    return;
  }
  const status = getUIStatus();
  if (status.running) {
    console.log(`  Command Center UI is already running.`);
    console.log(`  Open: ${status.url}`);
    return;
  }
  const url = await launchUIIfNeeded({ openBrowser: true });
  if (url) {
    console.log(`  Command Center UI launched.`);
    console.log(`  Open: ${url}`);
  } else {
    console.log(`  Could not launch the Command Center UI.`);
    if (process.env.CLAUDELINK_UI === "off") {
      console.log(`  CLAUDELINK_UI=off is set. Unset it to enable.`);
    }
  }
}

function showStatus() {
  const dbPath = path.join(NEXUS_DIR, "nexus.db");
  if (!fs.existsSync(dbPath)) {
    console.log("  No ClaudeLink database found. Run 'claudelink init' first.");
    return;
  }

  // Dynamic import to avoid requiring better-sqlite3 for CLI-only usage
  try {
    const Database = require("better-sqlite3");
    const db = new Database(dbPath, { readonly: true });

    const agents = db.prepare("SELECT * FROM agents ORDER BY registered_at DESC").all();
    const msgCount = db.prepare("SELECT COUNT(*) as count FROM messages WHERE read = 0").get() as any;
    const bulletinCount = db.prepare("SELECT COUNT(*) as count FROM bulletin").get() as any;

    console.log(`\n  ClaudeLink Status`);
    console.log(`  ─────────────────`);
    console.log(`  Database: ${dbPath}`);
    console.log(`  Unread messages: ${msgCount.count}`);
    console.log(`  Bulletin entries: ${bulletinCount.count}`);
    console.log(`  Registered agents: ${agents.length}\n`);

    for (const agent of agents as any[]) {
      let alive = false;
      try {
        process.kill(agent.pid, 0);
        alive = true;
      } catch {}

      const status = alive ? "ONLINE" : "OFFLINE";
      console.log(`    [${status}] ${agent.role} (pid: ${agent.pid}) - registered: ${agent.registered_at}`);
      if (agent.description) {
        console.log(`             ${agent.description}`);
      }
    }

    console.log();
    db.close();
  } catch (err: any) {
    console.log(`  Error reading database: ${err.message}`);
  }
}

// Stage 1 — `claudelink prompt-clear [--agent <role>]`. Emits the operator's
// standard "your context is high, want to clear/compact?" prompt to stdout
// with each agent's current measured numbers interpolated. Pure shell-paste
// convenience — no inject path, no terminal write, no /clear or /compact
// fired. The operator copies the block into a terminal manually.
//
// Why this exists: per the architect panel (2026-06-22), ~60% of the
// operator's friction in the manual flow is WATCHING many terminals, not
// typing. Shipping this lets the operator skip the "open the terminal, read
// the scrollback, type the prompt" loop while keeping the human checkpoint.
async function promptClearCommand(targetRole: string | null): Promise<void> {
  const dbPath = path.join(NEXUS_DIR, "nexus.db");
  if (!fs.existsSync(dbPath)) {
    console.log("  No ClaudeLink database found. Run 'claudelink init' first.");
    return;
  }
  const Database = require("better-sqlite3");
  const {
    latestTurnEconomics,
  } = await import("./context-watcher.js");
  const {
    effectiveContextWindow,
    cacheReadPricePerMtok,
    cwdForPid,
    projectIdFromCwd,
    PROJECTS_DIR,
  } = await import("./usage-reader.js");
  const { buildPromptClearText } = await import("./prompt-clear.js");

  const db = new Database(dbPath, { readonly: true });
  let agents: any[];
  try {
    agents = db
      .prepare(
        `SELECT id, role, pid, transcript_path
           FROM agents
          ORDER BY registered_at DESC`
      )
      .all();
  } finally {
    db.close();
  }

  const filtered = targetRole
    ? agents.filter((a) => a.role === targetRole)
    : agents;
  if (filtered.length === 0) {
    if (targetRole) {
      console.log(`  No registered agent with role "${targetRole}".`);
    } else {
      console.log("  No registered agents.");
    }
    return;
  }

  // DISPLAY/OBSERVATION resolver (read-only, feeds prompt-clear/status). Same rule
  // as the dashboard's findFleetTranscript: trust the agent's own transcript_path
  // whenever the file exists, even if stale — a stale own-transcript is the
  // terminal's real last size (idle), whereas the dir-heuristic fallback would
  // misattribute another agent's session in a shared repo. Heuristic only when
  // there's no own path or the file is gone. (Injection targeting keeps the
  // staleness guard in resolveSession — not this read-only path.)
  const findTranscript = (agent: {
    pid: number;
    transcript_path: string | null;
  }): string | null => {
    if (agent.transcript_path) {
      try {
        fs.statSync(agent.transcript_path); // exists → this agent's own session
        return agent.transcript_path;
      } catch {
        /* missing/unreadable → fall through to heuristic */
      }
    }
    const cwd = cwdForPid(agent.pid);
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
    return files[0].file;
  };

  let blocksEmitted = 0;
  for (const agent of filtered) {
    let alive = false;
    try {
      process.kill(agent.pid, 0);
      alive = true;
    } catch {
      /* dead */
    }
    if (!alive) continue;

    const transcript = findTranscript(agent);
    if (!transcript) {
      console.log(
        `# Agent: ${agent.role} — no live session transcript found, skipping.`
      );
      continue;
    }
    // A one-off CLI report may read a large file cold: allow 5 minutes.
    const econ = await latestTurnEconomics(transcript, 300_000);
    if (!econ) {
      console.log(
        `# Agent: ${agent.role} — no usage data in transcript, skipping.`
      );
      continue;
    }
    const block = buildPromptClearText({
      role: agent.role,
      model: econ.model,
      contextTokens: econ.contextTokens,
      windowTokens: effectiveContextWindow(econ.model, econ.contextTokens),
      perTurnUsd:
        (econ.contextTokens * cacheReadPricePerMtok(econ.model)) / 1_000_000,
    });
    if (blocksEmitted > 0) console.log("");
    console.log(block);
    blocksEmitted++;
  }

  if (blocksEmitted === 0 && targetRole) {
    console.log(
      `  No live session data for "${targetRole}" — the agent may be offline or its transcript has no usage records yet.`
    );
  }
}

// --- `claudelink usage` — subscription session/weekly usage widget ---------
// Opt-in, personal, local-only. Starts a transparent localhost proxy that
// scrapes the anthropic-ratelimit-unified-* response headers off your own
// Claude Code traffic into ~/.claudelink/quota.json, which the Command Center
// renders. Nothing here is active until you run it — a fresh install never
// routes any traffic through the proxy. See src/usage-proxy.ts for the auth-
// path security contract (token is forwarded untouched, never logged).

interface ProxyLock {
  pid: number;
  port: number;
  startedAt?: string;
}

function readProxyLock(): ProxyLock | null {
  try {
    const raw = JSON.parse(fs.readFileSync(PROXY_LOCK_PATH, "utf-8"));
    if (typeof raw?.pid === "number") return raw as ProxyLock;
  } catch {
    /* no/invalid lock */
  }
  return null;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function runningProxy(): ProxyLock | null {
  const lock = readProxyLock();
  if (lock && pidAlive(lock.pid)) return lock;
  // stale lock — clean it up so --on can restart cleanly
  // Only if it still names the dead pid: a restarted proxy may have just
  // written its own lock.
  if (lock) removeLockIfOwned(PROXY_LOCK_PATH, lock.pid);
  return null;
}

function baseUrlLine(port: number): string {
  return `export ANTHROPIC_BASE_URL=http://127.0.0.1:${port}`;
}

function printWiringHelp(port: number) {
  console.log(`
  To route your Claude Code traffic through the meter, export this in the
  shell BEFORE launching Claude Code (recommended — scoped to that terminal):

    ${baseUrlLine(port)}

  The proxy forwards every request to api.anthropic.com untouched — your auth
  token is never read or logged; only the rate-limit response headers are
  captured. It only sees traffic while it's running AND that env var is set.

  ⚠  IMPORTANT — do NOT bake ANTHROPIC_BASE_URL into ~/.claude/settings.json
     unless you also run this proxy as a login item. That env block is global
     and persistent: if the proxy is ever down (crash, reboot, or you forgot
     --off), EVERY Claude Code session will hang on connection-refused with no
     obvious hint that this is the cause. The shell export above limits the
     blast radius to one terminal, which you can just close.

  Turn it off any time with:  claudelink usage --off   (then unset the env var)
`);
}

function sleepMs(ms: number) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// Only ever signal a process that really is our proxy: the lock could name a
// pid that has since been reused by something else.
function isUsageProxyPid(pid: number): boolean {
  try {
    const { execFileSync } = require("child_process");
    const cmd: string = execFileSync("/bin/ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf-8" });
    const c = cmd.trim();
    // This package's own proxy file (paths may contain spaces), or any
    // `node .../usage-proxy.js [port]` (an older install of the package).
    return c.includes(path.join(__dirname, "usage-proxy.js")) || /^\S*node\S*\s+\S*usage-proxy\.js(\s+\d+)?$/.test(c);
  } catch {
    return false;
  }
}

function waitFor(cond: () => boolean, ms: number): boolean {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    sleepMs(200);
  }
  return cond();
}

function usageOn(port: number) {
  const proxyPath = path.join(__dirname, "usage-proxy.js");
  if (!fs.existsSync(proxyPath)) {
    console.log(`  Could not find the proxy at ${proxyPath}. Run 'npm run build' first.`);
    return;
  }
  if (!fs.existsSync(NEXUS_DIR)) fs.mkdirSync(NEXUS_DIR, { recursive: true });
  const logPath = path.join(NEXUS_DIR, "quota-proxy.log");

  if (supervisionSupported()) return usageOnSupervised(port, proxyPath, logPath, defaultSupervisorEnv());

  const existing = runningProxy();
  if (existing) {
    console.log(`  Usage meter proxy already running (pid ${existing.pid}, port ${existing.port}).`);
    printWiringHelp(existing.port);
    return;
  }
  const pid = spawnDetachedProxy(proxyPath, port, logPath);
  console.log(`  Usage meter proxy started (pid ${pid}, port ${port}).`);
  console.log(`  It does not restart by itself on this system. If it stops, run this command again.`);
  console.log(`  Log: ${logPath}`);
  console.log(`  Data: ${QUOTA_PATH} (localhost-only; never leaves this machine)`);
  printWiringHelp(port);
}

function spawnDetachedProxy(proxyPath: string, port: number, logPath: string): number | undefined {
  const out = fs.openSync(logPath, "a");
  const { spawn } = require("child_process");
  const child = spawn(process.execPath, [proxyPath, String(port)], {
    detached: true,
    stdio: ["ignore", out, out],
  });
  child.unref();
  return child.pid;
}

// macOS: the proxy runs under a per-user launch agent that restarts it within
// seconds if it stops and starts it again at login.
function usageOnSupervised(port: number, proxyPath: string, logPath: string, env: SupervisorEnv) {
  const spec = { nodePath: stableNodePath(process.execPath), proxyPath, port, logPath };
  const state = agentState(env);
  const existing = runningProxy();

  // Already supervised with the same program and port: nothing to do.
  if (state.loaded && existing && state.pid === existing.pid) {
    let same = false;
    try {
      const prog = parseAgentProgram(fs.readFileSync(agentPlistPath(env), "utf-8"));
      same = !!prog && prog.nodePath === spec.nodePath && prog.proxyPath === spec.proxyPath && prog.port === port;
    } catch {}
    if (same) {
      console.log(`  Usage meter proxy already running (pid ${existing.pid}, port ${existing.port}), restarts by itself.`);
      printWiringHelp(existing.port);
      return;
    }
  }

  // A proxy started the old way (no supervisor) holds the port. Stop it first,
  // or launchd would keep restarting a copy that cannot bind.
  if (existing && existing.pid !== state.pid) {
    if (!isUsageProxyPid(existing.pid)) {
      console.log(`  The lock names pid ${existing.pid}, which is not the usage proxy. Not touching it.`);
      console.log(`  Remove ${PROXY_LOCK_PATH} if no proxy is running, then run this command again.`);
      return;
    }
    console.log(`  Replacing the unsupervised proxy (pid ${existing.pid}) with one that restarts by itself.`);
    try {
      process.kill(existing.pid, "SIGTERM");
    } catch {}
    if (!waitFor(() => !pidAlive(existing.pid), 5000)) {
      console.log(`  pid ${existing.pid} did not stop within 5 seconds. Nothing changed; try again.`);
      return;
    }
  }

  const r = installAgent(env, spec);
  if (!r.ok) {
    // Never leave the terminals without a proxy: the old one may already be
    // stopped at this point. Fall back to a plain background process.
    console.log(`  Could not install the launch agent: ${r.error}`);
    removeAgent(env);
    const still = runningProxy();
    if (still) {
      console.log(`  The proxy is still running (pid ${still.pid}), without restart protection.`);
    } else {
      const pid = spawnDetachedProxy(proxyPath, port, logPath);
      console.log(`  Started the proxy as a plain background process instead (pid ${pid}, port ${port}).`);
      console.log(`  It does not restart by itself. Run this command again from a logged-in desktop session to fix that.`);
    }
    return;
  }
  const up = waitFor(() => {
    const st = agentState(env);
    const lock = readProxyLock();
    return !!st.pid && !!lock && lock.pid === st.pid;
  }, 8000);
  const st = agentState(env);
  if (up) {
    console.log(`  Usage meter proxy started (pid ${st.pid}, port ${port}).`);
  } else {
    console.log(`  Launch agent installed, but the proxy did not report ready within 8 seconds. Check ${logPath}.`);
  }
  console.log(`  It restarts by itself if it stops, and starts again when you log in.`);
  console.log(`  Launch agent: ${agentPlistPath(env)}`);
  console.log(`  Log: ${logPath}`);
  console.log(`  Data: ${QUOTA_PATH} (localhost-only; never leaves this machine)`);
  printWiringHelp(port);
}

function usageOff() {
  // The launch agent goes first: while it is loaded, launchd restarts a
  // stopped proxy within seconds.
  let removed = false;
  if (supervisionSupported()) {
    const env = defaultSupervisorEnv();
    const r = removeAgent(env);
    if (r.stillLoaded) {
      console.log(`  Could not unload the launch agent: ${r.error}`);
      console.log(`  The proxy is still running and launchd would restart it. Nothing was stopped.`);
      return;
    }
    removed = r.wasInstalled;
    if (removed) console.log(`  Removed the launch agent (${agentPlistPath(env)}).`);
  }
  const lock = readProxyLock();
  if (lock && pidAlive(lock.pid) && !isUsageProxyPid(lock.pid)) {
    // Alive but not recognisably the proxy (or ps is unavailable): do not
    // signal it, and keep the lock so nothing starts a second copy.
    console.log(`  The lock names pid ${lock.pid}, which is running but could not be confirmed as the proxy.`);
    console.log(`  Not stopping it. If it is the proxy, stop it with: kill ${lock.pid}`);
    return;
  }
  if (lock && pidAlive(lock.pid)) {
    try {
      process.kill(lock.pid, "SIGTERM");
      console.log(`  Stopped usage meter proxy (pid ${lock.pid}).`);
    } catch (e: any) {
      console.log(`  Could not stop pid ${lock.pid}: ${e?.message ?? e}`);
      return;
    }
  } else if (lock) {
    console.log("  Cleaned up a stale proxy lock.");
  } else if (!removed) {
    console.log("  Usage meter proxy is not running.");
    return;
  } else {
    console.log("  Usage meter proxy stopped.");
  }
  try {
    fs.unlinkSync(PROXY_LOCK_PATH);
  } catch {}
  console.log(`  Remember to unset the env var:  unset ANTHROPIC_BASE_URL`);
  console.log(
    `  If you added ANTHROPIC_BASE_URL to ~/.claude/settings.json, REMOVE it there\n  too — otherwise new Claude Code sessions will hang trying to reach the now-\n  stopped proxy.`
  );
}

function fmtCountdown(resetEpoch: number | null): string {
  if (resetEpoch == null) return "unknown";
  const secs = resetEpoch - Math.floor(Date.now() / 1000);
  if (secs <= 0) return "due now";
  const d = Math.floor(secs / 86400);
  const h = Math.floor((secs % 86400) / 3600);
  const m = Math.floor((secs % 3600) / 60);
  return d > 0 ? `${d}d ${h}h` : `${h}h ${String(m).padStart(2, "0")}m`;
}

function pct(u: number | null): string {
  return u == null ? "  ?%" : `${Math.round(u * 100)}%`;
}

function usageStatus() {
  const running = runningProxy();
  console.log(`\n  Usage meter`);
  console.log(`  ───────────`);
  console.log(
    running
      ? `  Proxy:   RUNNING (pid ${running.pid}, port ${running.port})`
      : `  Proxy:   stopped   (start with: claudelink usage --on)`
  );
  if (supervisionSupported()) {
    const env = defaultSupervisorEnv();
    if (agentInstalled(env)) {
      const st = agentState(env);
      const bits = [st.loaded ? "restarts by itself (launch agent)" : "launch agent installed but not loaded; run: claudelink usage --on"];
      if (st.runs != null && st.runs > 1) bits.push(`started ${st.runs} times since it was loaded`);
      if (st.lastExit && st.lastExit !== "(never exited)") bits.push(`last exit: ${st.lastExit}`);
      console.log(`  Restart: ${bits.join(", ")}`);
      const problem = agentPathProblem(env);
      if (problem) console.log(`  WARNING: ${problem}. Run: claudelink usage --on`);
      if (st.loaded && !running) {
        const why = lastStartFailure(path.join(NEXUS_DIR, "quota-proxy.log"));
        if (why) console.log(`  WARNING: the proxy keeps failing to start. Last log line: ${why}`);
      }
    } else if (running) {
      console.log(`  Restart: none. If it stops, metered terminals lose the API. Run: claudelink usage --on`);
    }
  }

  let rec: QuotaRecord | null = null;
  try {
    rec = JSON.parse(fs.readFileSync(QUOTA_PATH, "utf-8"));
  } catch {
    /* no data yet */
  }
  if (!rec) {
    console.log(
      `  Data:    none yet (${QUOTA_PATH})\n\n  Once the proxy is running and ANTHROPIC_BASE_URL points at it, the\n  numbers appear after your next Claude Code request.\n`
    );
    return;
  }

  const fr = quotaFreshness(rec, Date.now(), !!running);
  console.log(`  As of:   ${rec.capturedAt} (${fr.ageMin}m ago)`);
  if (fr.stale) {
    console.log(
      `\n  STALE: no reading for ${fr.ageMin}m. These figures are out of date.\n` +
        (running
          ? `  The proxy is running but no terminal launched through it has made a\n  request. Start one with: claude-metered\n`
          : `  Start the proxy (claudelink usage --on), then a terminal with: claude-metered\n`)
    );
  }
  if (rec.overallStatus) console.log(`  Status:  ${rec.overallStatus}`);
  // A window whose reset time has passed has reset since this reading: its old
  // percentage describes a window that no longer exists, so don't print it.
  const line = (label: string, w: any, expired: boolean, suffix = "") =>
    console.log(
      expired
        ? `  ${label} ----  · window has reset since this reading`
        : `  ${label} ${pct(w.utilization).padStart(4)} used  · resets in ${fmtCountdown(w.resetEpoch)}${suffix}`
    );
  if (rec.session) line("Session:", rec.session, fr.sessionExpired);
  if (rec.weekly) line("Weekly: ", rec.weekly, fr.weeklyExpired);
  if (rec.fable) {
    const fAge = Math.round((Date.now() - rec.fable.capturedAtMs) / 60000);
    line("Fable:  ", rec.fable, fr.fableExpired, `  (weekly pool, as of ${fAge}m ago)`);
  }
  if (rec.binding) console.log(`  Binding: ${rec.binding}`);
  console.log();
}

function usageCommand(args: string[]) {
  const portIdx = args.indexOf("--port");
  const port =
    portIdx >= 0 && portIdx + 1 < args.length
      ? Number(args[portIdx + 1]) || DEFAULT_PROXY_PORT
      : DEFAULT_PROXY_PORT;

  if (args.includes("--off") || args.includes("stop")) return usageOff();
  if (args.includes("--on") || args.includes("start")) return usageOn(port);
  return usageStatus();
}

function resetDB() {
  const dbPath = path.join(NEXUS_DIR, "nexus.db");
  if (fs.existsSync(dbPath)) {
    fs.unlinkSync(dbPath);
    // Clean up WAL files if present
    if (fs.existsSync(dbPath + "-wal")) fs.unlinkSync(dbPath + "-wal");
    if (fs.existsSync(dbPath + "-shm")) fs.unlinkSync(dbPath + "-shm");
    console.log("  ClaudeLink database cleared. All messages and registrations removed.");
  } else {
    console.log("  No database found. Nothing to reset.");
  }
}

// --- Main ---
const args = process.argv.slice(2);
const command = args[0];

printBanner();

switch (command) {
  case "init": {
    const isGlobal = args.includes("--global");
    const wantAll = args.includes("--all");
    const wantBoth = args.includes("--both");
    const wantClaude = args.includes("--claude");
    const wantCodex = args.includes("--codex");
    const wantGemini = args.includes("--gemini");
    const wantGoose = args.includes("--goose");

    let clients: Client[];
    if (wantAll) {
      clients = ["claude", "codex", "gemini", "goose"];
    } else if (wantBoth) {
      clients = ["claude", "codex"];
    } else {
      const explicit = [
        wantClaude ? "claude" : null,
        wantCodex ? "codex" : null,
        wantGemini ? "gemini" : null,
        wantGoose ? "goose" : null,
      ].filter(Boolean) as Client[];
      clients = explicit.length > 0 ? explicit : ["claude"];
    }

    if (isGlobal) {
      initGlobal(clients);
    } else {
      initProject(clients);
    }
    break;
  }
  case "status":
    showStatus();
    break;
  case "doctor": {
    const { runDoctor, defaultDoctorEnv } = require("./doctor.js");
    const { checks, ok } = runDoctor(defaultDoctorEnv());
    const mark: Record<string, string> = { ok: "ok  ", warn: "WARN", fail: "FAIL" };
    for (const c of checks) console.log(`  [${mark[c.level]}] ${c.label}: ${c.detail}`);
    console.log(ok ? "\n  No problems that stop ClaudeLink from starting.\n" : "\n  Fix the FAIL lines above, then open a new terminal.\n");
    if (!ok) process.exitCode = 1;
    break;
  }
  case "ui":
    uiCommand(args.includes("--stop") || args.includes("stop"));
    break;
  case "install-hooks":
    installHooks(
      args.includes("--global") ? "global" : "project",
      args.includes("--uninstall")
    );
    break;
  case "usage":
    usageCommand(args.slice(1));
    break;
  case "reset":
    resetDB();
    break;
  case "restore": {
    const flagValue = (name: string): string | null => {
      const i = args.indexOf(name);
      return i >= 0 && i + 1 < args.length ? args[i + 1] : null;
    };
    const go = args.includes("--go");
    const only = (flagValue("--only") ?? "").split(",").map((r) => r.trim()).filter(Boolean);
    import("./fleet-restore.js").then(async (fr) => {
      const snap = fr.readSnapshot();
      if (!snap || snap.agents.length === 0) {
        console.error("  No fleet snapshot yet. The Command Center writes one about every minute.");
        process.exitCode = 1;
        return;
      }
      const panes = fr.listItermPanes();
      if (panes === null) {
        console.error("  Could not read iTerm2 panes (not running, or busy). Try again.");
        process.exitCode = 1;
        return;
      }
      // Test aid: match as if iTerm2 had handed out new pane ids (as it may
      // after a restart), so the folder rules decide.
      const agents = args.includes("--ignore-pane-ids")
        ? snap.agents.map((a) => ({ ...a, paneUniqueId: null }))
        : snap.agents;
      const matches = fr.matchPanes(agents, panes);
      console.log(fr.formatPreview(matches, panes, snap));
      // The metered resume command needs the usage proxy. After a reboot the
      // proxy is down and its lock file is stale, so test the port itself,
      // not the lock's pid (a pid can be reused).
      const nexusDir = path.join(os.homedir(), ".claudelink");
      const proxyUp = await new Promise<boolean>((resolve) => {
        let port = 8788;
        try {
          const lock = JSON.parse(fs.readFileSync(path.join(nexusDir, "quota-proxy.lock"), "utf8"));
          if (Number.isInteger(lock?.port)) port = lock.port;
        } catch { /* default port */ }
        const sock = require("net").connect({ host: "127.0.0.1", port });
        const done = (ok: boolean) => { sock.destroy(); resolve(ok); };
        sock.setTimeout(1500, () => done(false));
        sock.once("connect", () => done(true));
        sock.once("error", () => done(false));
      });
      // Plan Usage counts as set up if it ever ran here: it leaves a lock or a reading.
      const usageSetUp = fs.existsSync(path.join(nexusDir, "quota-proxy.lock")) || fs.existsSync(path.join(nexusDir, "quota.json"));
      const mode = fr.resumeMode({ plainFlag: args.includes("--plain"), proxyUp, usageSetUp });
      const plan = fr.planRestore(matches, { only, allowMedium: args.includes("--allow-medium"), plain: mode === "plain" });
      console.log("");
      console.log(go ? "Restoring:" : "With --go this would type:");
      for (const a of plan.actions) console.log(`  ${a.role} -> ${a.tty}\n      ${a.command}\n      ${a.registerText}`);
      if (plan.actions.length === 0) console.log("  (nothing)");
      if (plan.skipped.length) {
        console.log("Skipped:");
        for (const s of plan.skipped) console.log(`  ${s.role}: ${s.reason}`);
      }
      if (plan.actions.length && mode === "plain") {
        console.log("");
        console.log("  Resuming with plain `claude` (no Plan Usage meter). Your sessions come back");
        console.log("  the same; the Command Center's Plan Usage tile just gets no readings from them.");
        console.log("  To meter them: claudelink usage --on, add the claude-metered function from the");
        console.log("  README, and run restore without --plain.");
      }
      if (plan.actions.length && mode === "refuse") {
        console.log("");
        console.log("  Plan Usage is set up on this machine but its proxy is not running.");
        console.log("  Start it:        claudelink usage --on     then run this command again.");
        console.log("  Or skip the meter for this restore:  add --plain");
      }
      if (!go || plan.actions.length === 0) return;
      if (mode === "refuse") {
        console.error("\n  Nothing was typed.");
        process.exitCode = 1;
        return;
      }
      console.log("");
      const batch = Number(flagValue("--batch"));
      const res = await fr.runRestore(plan, (l) => console.log("  " + l), {
        batchSize: Number.isInteger(batch) && batch > 0 ? batch : undefined,
      });
      console.log("");
      console.log(`Done. Registered: ${res.registered.length}. Not confirmed: ${res.notConfirmed.length}${res.notConfirmed.length ? " (" + res.notConfirmed.join(", ") + ")" : ""}.`);
      if (res.notConfirmed.length) process.exitCode = 1;
    }).catch((e: any) => {
      console.error(`  restore failed: ${e?.message ?? String(e)}`);
      process.exitCode = 1;
    });
    break;
  }
  case "prompt-clear": {
    const agentIdx = args.indexOf("--agent");
    const role =
      agentIdx >= 0 && agentIdx + 1 < args.length ? args[agentIdx + 1] : null;
    promptClearCommand(role).catch((e: any) => {
      console.error(`  prompt-clear failed: ${e?.message ?? String(e)}`);
      process.exitCode = 1;
    });
    break;
  }
  case "help":
  case "--help":
  case "-h":
    showHelp();
    break;
  default:
    if (command) {
      console.log(`  Unknown command: ${command}\n`);
    }
    showHelp();
    break;
}
