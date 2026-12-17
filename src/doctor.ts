// `claudelink doctor`: checks that the AI clients and hooks can start
// ClaudeLink from any terminal. Read-only; changes nothing.

import fs from "fs";
import os from "os";
import path from "path";
import {
  BARE_SERVER_COMMAND,
  BIN_SCRIPTS,
  binScriptPath,
  fileExists,
  isOurHookCommand,
  parseQuotedCommand,
} from "./launch-paths.js";

export type Level = "ok" | "warn" | "fail";
export interface Check {
  level: Level;
  label: string;
  detail: string;
}

export interface DoctorEnv {
  home: string;
  cwd: string;
  nodeVersion: string; // process.versions.node
  nodePath: string; // process.execPath
  baseDir: string; // directory of the compiled module (for bin/)
  loadSqlite: () => void; // throws when the native addon cannot load
}

const RERUN = "run `claudelink init --global` (and `claudelink install-hooks --global` if you use the hooks) in a terminal where `node --version` works";

function readJson(p: string): any {
  try {
    return JSON.parse(fs.readFileSync(p, "utf-8"));
  } catch {
    return undefined;
  }
}

// Checks one launch (command + args) as an AI client would start it.
function launchCheck(label: string, command: unknown, args: unknown): Check {
  if (typeof command !== "string" || command === "") {
    return { level: "fail", label, detail: "no command set" };
  }
  if (command === BARE_SERVER_COMMAND) {
    return {
      level: "warn",
      label,
      detail: `uses the bare name "${BARE_SERVER_COMMAND}": it starts only when the client was opened from a terminal that has Node on PATH. To make it work from any terminal, ${RERUN}.`,
    };
  }
  if (path.isAbsolute(command) && !fileExists(command)) {
    return {
      level: "fail",
      label,
      detail: `${command} does not exist (Node was removed or switched). ${RERUN[0].toUpperCase() + RERUN.slice(1)}.`,
    };
  }
  const list = Array.isArray(args) ? args : [];
  for (const a of list) {
    if (typeof a === "string" && path.isAbsolute(a) && !fileExists(a)) {
      return { level: "fail", label, detail: `${a} does not exist. ${RERUN[0].toUpperCase() + RERUN.slice(1)}.` };
    }
  }
  return { level: "ok", label, detail: [command, ...list].join(" ") };
}

// Reads command/args of [mcp_servers.claudelink] from a Codex config.toml.
// Understands one-line basic ("...") and literal ('...') strings and a
// trailing comment. `unreadable` is set when a command/args line is there
// but not in a form read here (multi-line, url server, ...), so the doctor
// can say "could not check" instead of reporting a failure.
export function codexLaunch(
  text: string
): { command?: string; args?: string[]; unreadable?: boolean } | null {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => /^\s*\[mcp_servers\.claudelink\]\s*(#.*)?$/.test(l));
  if (start < 0) return null;
  const out: { command?: string; args?: string[]; unreadable?: boolean } = {};
  const str = String.raw`"(?:[^"\\]|\\.)*"|'[^']*'`;
  const parseStr = (t: string): string => (t.startsWith("'") ? t.slice(1, -1) : JSON.parse(t));
  for (let i = start + 1; i < lines.length && !/^\s*\[/.test(lines[i]); i++) {
    const line = lines[i];
    if (/^\s*url\s*=/.test(line)) out.unreadable = true;
    if (!/^\s*(command|args)\s*=/.test(line)) continue;
    try {
      const c = new RegExp(`^\\s*command\\s*=\\s*(${str})\\s*(#.*)?$`).exec(line);
      if (c) {
        out.command = parseStr(c[1]);
        continue;
      }
      const a = new RegExp(`^\\s*args\\s*=\\s*\\[\\s*((?:(?:${str})\\s*,?\\s*)*)\\]\\s*(#.*)?$`).exec(line);
      if (a) {
        out.args = [...a[1].matchAll(new RegExp(str, "g"))].map((m) => parseStr(m[0]));
        continue;
      }
    } catch {
      // fall through to unreadable
    }
    out.unreadable = true;
  }
  return out;
}

function hookChecks(settingsFile: string, scope: string): Check[] {
  const s = readJson(settingsFile);
  if (!s?.hooks) return [];
  const checks: Check[] = [];
  for (const [event, bin] of [
    ["Stop", "claudelink-stop-hook"],
    ["UserPromptSubmit", "claudelink-prompt-hook"],
  ] as const) {
    for (const group of Array.isArray(s.hooks[event]) ? s.hooks[event] : []) {
      for (const h of Array.isArray(group?.hooks) ? group.hooks : []) {
        if (!isOurHookCommand(h?.command, bin)) continue;
        const label = `${scope} ${event} hook`;
        const parts = parseQuotedCommand(h.command);
        if (parts && parts.length === 2) {
          checks.push(launchCheck(label, parts[0], [parts[1]]));
        } else {
          checks.push({
            level: "warn",
            label,
            detail: `"${h.command}" needs node on PATH in the terminal where Claude Code was started. To make it work from any terminal, run \`claudelink install-hooks${scope === "global" ? " --global" : ""}\` again.`,
          });
        }
      }
    }
  }
  return checks;
}

export function runDoctor(env: DoctorEnv): { checks: Check[]; ok: boolean } {
  const checks: Check[] = [];

  const major = Number(env.nodeVersion.split(".")[0]);
  checks.push(
    major >= 20
      ? { level: "ok", label: "Node", detail: `v${env.nodeVersion} at ${env.nodePath}` }
      : { level: "fail", label: "Node", detail: `v${env.nodeVersion} is too old; ClaudeLink needs Node 20 or later` }
  );

  for (const bin of Object.keys(BIN_SCRIPTS)) {
    const p = binScriptPath(bin, env.baseDir);
    if (!fileExists(p)) checks.push({ level: "fail", label: "Package", detail: `${p} is missing; reinstall ClaudeLink` });
  }
  if (!checks.some((c) => c.label === "Package")) {
    checks.push({ level: "ok", label: "Package", detail: path.resolve(env.baseDir, "..") });
  }

  try {
    env.loadSqlite();
    checks.push({ level: "ok", label: "SQLite addon", detail: "loads" });
  } catch (e: any) {
    checks.push({
      level: "fail",
      label: "SQLite addon",
      detail: `does not load (${String(e?.message ?? e).split("\n")[0]}). Reinstall with: npm install -g claudelink --allow-scripts=better-sqlite3`,
    });
  }

  const claudeJson = readJson(path.join(env.home, ".claude.json"));
  const userEntry = claudeJson?.mcpServers?.claudelink;
  if (userEntry) checks.push(launchCheck("Claude Code (global)", userEntry.command, userEntry.args));

  const projectMcp = readJson(path.join(env.cwd, ".mcp.json"));
  const projEntry = projectMcp?.mcpServers?.claudelink;
  if (projEntry) {
    // A project file is meant to stay portable; the bare name is expected.
    checks.push(
      projEntry.command === BARE_SERVER_COMMAND
        ? {
            level: "ok",
            label: "Claude Code (this project)",
            detail: `.mcp.json uses "${BARE_SERVER_COMMAND}" (start Claude Code from a terminal where \`node --version\` works)`,
          }
        : launchCheck("Claude Code (this project)", projEntry.command, projEntry.args)
    );
  }

  const tomlPath = path.join(env.home, ".codex", "config.toml");
  if (fs.existsSync(tomlPath)) {
    const c = codexLaunch(fs.readFileSync(tomlPath, "utf-8"));
    if (c?.unreadable) {
      checks.push({
        level: "warn",
        label: "Codex CLI",
        detail: `could not read the claudelink entry in ${tomlPath}; check its command and args by hand`,
      });
    } else if (c) checks.push(launchCheck("Codex CLI", c.command, c.args));
  }

  const gemini = readJson(path.join(env.home, ".gemini", "settings.json"))?.mcpServers?.claudelink;
  if (gemini) checks.push(launchCheck("Gemini CLI", gemini.command, gemini.args));

  checks.push(...hookChecks(path.join(env.home, ".claude", "settings.json"), "global"));
  if (path.resolve(env.cwd) !== path.resolve(env.home)) {
    checks.push(...hookChecks(path.join(env.cwd, ".claude", "settings.json"), "project"));
  }

  if (!userEntry && !projEntry && !checks.some((c) => c.label === "Codex CLI" || c.label === "Gemini CLI")) {
    checks.push({
      level: "warn",
      label: "AI clients",
      detail: "no ClaudeLink server entry found; run `claudelink init --global` (all projects) or `claudelink init` (this folder)",
    });
  }

  return { checks, ok: !checks.some((c) => c.level === "fail") };
}

export function defaultDoctorEnv(): DoctorEnv {
  return {
    home: os.homedir(),
    cwd: process.cwd(),
    nodeVersion: process.versions.node,
    nodePath: process.execPath,
    baseDir: __dirname,
    loadSqlite: () => {
      const Database = require("better-sqlite3");
      new Database(":memory:").close();
    },
  };
}
