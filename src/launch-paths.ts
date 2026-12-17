// How AI clients and Claude Code hooks start ClaudeLink's programs.
//
// The bin scripts start with `#!/usr/bin/env node`, so they need `node` on
// PATH. An AI client started from a terminal that was opened before Node was
// installed (common right after installing nvm) has no such PATH: a bare
// `claudelink-server` is "not found", and even an absolute script path fails
// with "env: node: No such file". So global client configs and hooks name the
// Node binary by absolute path and pass the script as its argument.
//
// The project-level .mcp.json keeps the bare name: it may be committed and
// shared, so it must not carry machine-specific paths.
//
// With nvm the Node path contains the version. After switching Node the old
// path is gone; `claudelink doctor` detects that and says to re-run setup.

import path from "path";
import fs from "fs";

export const BARE_SERVER_COMMAND = "claudelink-server";

// bin name (as in package.json) -> script file inside the package's bin/.
export const BIN_SCRIPTS: Record<string, string> = {
  "claudelink-server": "server.js",
  "claudelink-stop-hook": "stop-hook.js",
  "claudelink-prompt-hook": "prompt-hook.js",
};

// The Node binary to write into configs. process.execPath is the resolved
// real file, which for Homebrew, Volta, asdf and fnm sits in a versioned
// folder that an upgrade deletes. So prefer the `node` found on PATH (not
// resolved) when it is a link to this same binary, e.g. /opt/homebrew/bin/node.
// With nvm the PATH entry is itself the versioned file, so nothing changes.
export function nodeBinary(
  env: NodeJS.ProcessEnv = process.env,
  execPath: string = process.execPath
): string {
  const cached = nodeBinaryCache.get(`${env.PATH ?? ""}\0${execPath}`);
  if (cached) return cached;
  let found = execPath;
  try {
    const real = fs.realpathSync(execPath);
    for (const dir of (env.PATH ?? "").split(path.delimiter)) {
      if (!dir || !path.isAbsolute(dir)) continue;
      // Per-shell link folders (fnm's fnm_multishells, anything in a temp or
      // runtime folder) vanish when the shell or session ends.
      if (isShortLivedDir(dir, env)) continue;
      const candidate = path.join(dir, process.platform === "win32" ? "node.exe" : "node");
      try {
        if (fs.realpathSync(candidate) === real) {
          found = candidate;
          break;
        }
      } catch {
        // not in this folder
      }
    }
  } catch {
    // keep execPath
  }
  nodeBinaryCache.set(`${env.PATH ?? ""}\0${execPath}`, found);
  return found;
}
const nodeBinaryCache = new Map<string, string>();

function isShortLivedDir(dir: string, env: NodeJS.ProcessEnv): boolean {
  if (/fnm_multishells/i.test(dir)) return true;
  const under = (root: string | undefined) => {
    if (!root) return false;
    const rel = path.relative(root, dir);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  };
  return under(env.TMPDIR) || under(env.XDG_RUNTIME_DIR);
}

// Absolute path of a bin script in this installed package. `baseDir` is the
// compiled module's directory (dist/ when installed, src/ under tsx); bin/
// sits next to it in both cases.
export function binScriptPath(binName: string, baseDir: string = __dirname): string {
  const file = BIN_SCRIPTS[binName];
  if (!file) throw new Error(`unknown ClaudeLink program: ${binName}`);
  return path.resolve(baseDir, "..", "bin", file);
}

export interface Launch {
  command: string;
  args: string[];
}

export function serverLaunch(baseDir?: string): Launch {
  return { command: nodeBinary(), args: [binScriptPath("claudelink-server", baseDir)] };
}

// POSIX shell single-quoting. Claude Code runs hook commands through a shell.
export function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export function commandLine(command: string, args: string[]): string {
  return [command, ...args].map(shellQuote).join(" ");
}

export function hookCommand(binName: string, baseDir?: string): string {
  return commandLine(nodeBinary(), [binScriptPath(binName, baseDir)]);
}

// True when a hook command (old or new form) belongs to this bin: the old
// form ends with the bin name ("/…/bin/claudelink-stop-hook"), the new form
// names the script ("'/…/claudelink/bin/stop-hook.js'").
export function isOurHookCommand(command: unknown, binName: string): boolean {
  if (typeof command !== "string") return false;
  if (command.endsWith(binName)) return true;
  const file = BIN_SCRIPTS[binName];
  if (!file) return false;
  // This installation's own script, whatever its folder is called (a git
  // checkout need not be named "claudelink").
  if (parseQuotedCommand(command.trim())?.includes(binScriptPath(binName))) return true;
  return ourScriptPattern(file).test(command.trim());
}

// Matches a path to one of this package's bin scripts: installed
// (…/node_modules/claudelink/bin/x.js) or a checkout (…/ClaudeLink/bin/x.js).
// Either separator, so Windows paths match too.
export function ourScriptPattern(file: string): RegExp {
  return new RegExp(`claudelink[^\\\\/']*[\\\\/]bin[\\\\/]${file.replace(".", "\\.")}'?$`, "i");
}

// True for a process command line (as `ps` shows it) of a ClaudeLink MCP
// server, started either through the bin name or as node + server.js.
export function isServerCommandLine(cmd: string): boolean {
  if (cmd.includes(BARE_SERVER_COMMAND)) return true;
  return /claudelink[^\\/'"\s]*[\\/]bin[\\/]server\.js(\s|'|"|$)/i.test(cmd);
}

// Splits a command line written by commandLine() back into its parts.
// Returns null for anything that is not entirely single-quoted words.
export function parseQuotedCommand(line: string): string[] | null {
  const parts: string[] = [];
  const re = /\s*'((?:[^']|'\\'')*)'/y;
  let m: RegExpExecArray | null;
  let pos = 0;
  while (pos < line.length) {
    re.lastIndex = pos;
    m = re.exec(line);
    if (!m) return line.slice(pos).trim() === "" ? parts : null;
    parts.push(m[1].replace(/'\\''/g, "'"));
    pos = re.lastIndex;
  }
  return parts.length ? parts : null;
}

export function fileExists(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

// Installs or refreshes one ClaudeLink hook in a Claude Code settings object.
// "updated" rewrites every entry of ours whose command differs (an old bare
// path, or a Node version that is gone), keeping its timeout and position;
// other hooks are never touched.
export function upsertHook(
  settings: any,
  event: string,
  binName: string,
  command: string,
  timeout: number
): "added" | "updated" | "skipped" {
  if (!settings.hooks) settings.hooks = {};
  if (!Array.isArray(settings.hooks[event])) settings.hooks[event] = [];
  let found = false;
  let changed = false;
  for (const group of settings.hooks[event]) {
    if (!Array.isArray(group?.hooks)) continue;
    for (const h of group.hooks) {
      if (!isOurHookCommand(h?.command, binName)) continue;
      found = true;
      if (h.command !== command) {
        h.command = command;
        changed = true;
      }
    }
  }
  if (found) return changed ? "updated" : "skipped";
  settings.hooks[event].push({ matcher: "", hooks: [{ type: "command", command, timeout }] });
  return "added";
}

function tomlString(s: string): string {
  return JSON.stringify(s); // TOML basic strings use the same escapes for paths
}

// Rewrites the command of an existing [mcp_servers.claudelink] table in a
// Codex config.toml, leaving every other line (per-tool approval tables,
// other servers, comments) as it was. Returns null when there is no such
// table, and the same text with changed=false when it already matches.
// Returns { refused } and changes nothing when the table is not one this
// line-based edit can safely handle (multi-line values, an HTTP `url`
// server) or holds a command ClaudeLink did not write (a user's wrapper):
// the caller then prints the block for the user to apply by hand.
export function rewriteCodexToml(
  text: string,
  launch: Launch
): { text: string; changed: boolean } | { refused: string } | null {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => /^\s*\[mcp_servers\.claudelink\]\s*(#.*)?\r?$/.test(l));
  if (start < 0) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^\s*\[/.test(lines[i])) {
      end = i;
      break;
    }
  }
  const body = lines.slice(start + 1, end);
  const single = /^\s*(command|args)\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*'|\[[^\]]*\])\s*(#.*)?\r?$/;
  const ours: string[] = [];
  for (const l of body) {
    if (/^\s*url\s*=/.test(l)) return { refused: "the entry is an HTTP server (url)" };
    if (!/^\s*(command|args)\s*=/.test(l)) continue;
    if (!single.test(l)) return { refused: "command or args spans several lines" };
    ours.push(l);
  }
  const launchText = ours.join("\n");
  const ownScript = JSON.stringify(binScriptPath(BARE_SERVER_COMMAND)).slice(1, -1);
  if (ours.length > 0 && !launchText.includes(BARE_SERVER_COMMAND) && !launchText.includes(ownScript) && !/claudelink[^\\/'"]*[\\/]+bin[\\/]+server\.js/i.test(launchText)) {
    return { refused: "the entry runs a command ClaudeLink did not write" };
  }
  const kept = body.filter((l) => !/^\s*(command|args)\s*=/.test(l));
  const want = [
    `command = ${tomlString(launch.command)}`,
    `args = [${launch.args.map(tomlString).join(", ")}]`,
  ];
  const next = [...lines.slice(0, start + 1), ...want, ...kept, ...lines.slice(end)];
  const out = next.join("\n");
  return { text: out, changed: out !== text };
}

// True for the entry older versions wrote: the bare command, no args, no env.
// Only such an entry is replaced automatically; anything else is the user's.
export function isDefaultClaudeEntry(entry: any): boolean {
  if (!entry || typeof entry !== "object") return false;
  if (entry.command !== BARE_SERVER_COMMAND) return false;
  const noArgs = entry.args === undefined || (Array.isArray(entry.args) && entry.args.length === 0);
  const noEnv = entry.env === undefined || (typeof entry.env === "object" && Object.keys(entry.env).length === 0);
  return noArgs && noEnv;
}

// An entry ClaudeLink itself wrote: the old bare default, or Node plus this
// package's server script (possibly an older Node that is gone). No env.
export function isReplaceableClaudeEntry(entry: any): boolean {
  if (isDefaultClaudeEntry(entry)) return true;
  if (!entry || typeof entry !== "object") return false;
  const noEnv = entry.env === undefined || (typeof entry.env === "object" && Object.keys(entry.env).length === 0);
  return (
    noEnv &&
    typeof entry.command === "string" &&
    Array.isArray(entry.args) &&
    entry.args.length === 1 &&
    typeof entry.args[0] === "string" &&
    (entry.args[0] === binScriptPath(BARE_SERVER_COMMAND) || ourScriptPattern("server.js").test(entry.args[0]))
  );
}

export function sameLaunch(entry: any, launch: Launch): boolean {
  return (
    !!entry &&
    entry.command === launch.command &&
    Array.isArray(entry.args) &&
    entry.args.length === launch.args.length &&
    entry.args.every((a: unknown, i: number) => a === launch.args[i])
  );
}
