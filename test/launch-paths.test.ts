// Pins how ClaudeLink is started by AI clients and Claude Code hooks when the
// client's PATH has no Node (a terminal opened before nvm was installed):
// global configs and hooks name Node and the script by absolute path, and the
// generated commands run with PATH=/usr/bin:/bin.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync, spawn } from "node:child_process";
import {
  binScriptPath,
  commandLine,
  hookCommand,
  isOurHookCommand,
  isReplaceableClaudeEntry,
  isServerCommandLine,
  nodeBinary,
  parseQuotedCommand,
  rewriteCodexToml,
  sameLaunch,
  serverLaunch,
  upsertHook,
} from "../src/launch-paths.js";
import { runDoctor, codexLaunch, type DoctorEnv } from "../src/doctor.js";

const BARE_PATH = "/usr/bin:/bin";
const repo = path.resolve(__dirname, "..");
const srcDir = path.join(repo, "src");
const nodeOnBarePath = spawnSync("/bin/sh", ["-c", "command -v node"], { env: { PATH: BARE_PATH } }).status === 0;

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("a generated command line runs with a PATH that has no node", () => {
  const dir = tmp("cl-launch-");
  const script = path.join(dir, "it's here.js"); // a quote in the path
  fs.writeFileSync(script, "process.stdout.write('ran:' + process.argv.slice(2).join(','));\n");
  const line = commandLine(process.execPath, [script]);
  const r = spawnSync("/bin/sh", ["-c", line], { env: { PATH: BARE_PATH }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "ran:");
  assert.deepEqual(parseQuotedCommand(line), [process.execPath, script]);
});

test("the old forms fail with that PATH (the defect this fixes)", { skip: nodeOnBarePath && "node is in /usr/bin or /bin here" }, () => {
  const dir = tmp("cl-shebang-");
  const script = path.join(dir, "s.js");
  fs.writeFileSync(script, "#!/usr/bin/env node\nconsole.log('x')\n");
  fs.chmodSync(script, 0o755);
  const bare = spawnSync("/bin/sh", ["-c", "claudelink-server"], { env: { PATH: BARE_PATH } });
  assert.equal(bare.status, 127, "bare name: command not found");
  const abs = spawnSync("/bin/sh", ["-c", `'${script}'`], { env: { PATH: BARE_PATH }, encoding: "utf8" });
  assert.equal(abs.status, 127, "absolute script path: env cannot find node");
});

test("server and hook launches name node and this package's bin scripts", () => {
  const l = serverLaunch(srcDir);
  assert.equal(l.command, nodeBinary());
  assert.equal(fs.realpathSync(l.command), fs.realpathSync(process.execPath), "the same Node binary");
  assert.deepEqual(l.args, [path.join(repo, "bin", "server.js")]);
  for (const bin of ["claudelink-server", "claudelink-stop-hook", "claudelink-prompt-hook"]) {
    assert.ok(fs.existsSync(binScriptPath(bin, srcDir)), bin);
  }
  assert.equal(
    hookCommand("claudelink-stop-hook", srcDir),
    `'${nodeBinary()}' '${path.join(repo, "bin", "stop-hook.js")}'`
  );
  assert.throws(() => binScriptPath("nope", srcDir));
});

const built = fs.existsSync(path.join(repo, "dist", "index.js")) && fs.existsSync(path.join(repo, "dist", "hooks", "user-prompt-submit-hook.js"));

test("the real hook and server start with PATH=/usr/bin:/bin", { skip: !built && "run npm run build first" }, async () => {
  const home = tmp("cl-home-");
  const env = { PATH: BARE_PATH, HOME: home, CLAUDELINK_UI: "off" };

  const hook = spawnSync("/bin/sh", ["-c", hookCommand("claudelink-prompt-hook", srcDir)], {
    env,
    input: "{}",
    encoding: "utf8",
  });
  assert.notEqual(hook.status, 127, hook.stderr);
  assert.equal(hook.status, 0, hook.stderr);

  const l = serverLaunch(srcDir);
  const child = spawn(l.command, l.args, { env, stdio: ["pipe", "pipe", "pipe"] });
  const reply = await new Promise<string>((resolve, reject) => {
    let out = "";
    const timer = setTimeout(() => reject(new Error("no reply in 15 s")), 15_000);
    child.stdout.on("data", (d) => {
      out += d;
      if (out.includes("\n")) {
        clearTimeout(timer);
        resolve(out);
      }
    });
    child.on("error", reject);
    child.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "0" } },
      }) + "\n"
    );
  });
  child.kill();
  const msg = JSON.parse(reply.split("\n")[0]);
  assert.equal(msg.id, 1);
  assert.ok(msg.result?.serverInfo, "initialize answered");
});

test("hook entries: old and new forms are recognised, refreshed in place, others untouched", () => {
  assert.ok(isOurHookCommand("/x/bin/claudelink-stop-hook", "claudelink-stop-hook"));
  assert.ok(isOurHookCommand("claudelink-stop-hook", "claudelink-stop-hook"));
  assert.ok(isOurHookCommand("'/n/node' '/g/lib/node_modules/claudelink/bin/stop-hook.js'", "claudelink-stop-hook"));
  assert.ok(!isOurHookCommand("'/n/node' '/g/claudelink/bin/stop-hook.js'", "claudelink-prompt-hook"));
  assert.ok(!isOurHookCommand("P=$(pgrep -f claudelink-server); echo", "claudelink-prompt-hook"));
  assert.ok(!isOurHookCommand(undefined, "claudelink-stop-hook"));

  const other = { type: "command", command: "my-own-hook", timeout: 3 };
  const settings: any = {
    hooks: {
      Stop: [{ matcher: "", hooks: [other, { type: "command", command: "claudelink-stop-hook", timeout: 10 }] }],
    },
  };
  const cmd = "'/n/node' '/g/claudelink/bin/stop-hook.js'";
  assert.equal(upsertHook(settings, "Stop", "claudelink-stop-hook", cmd, 10), "updated");
  assert.deepEqual(settings.hooks.Stop[0].hooks[0], other, "other hook untouched");
  assert.equal(settings.hooks.Stop[0].hooks[1].command, cmd);
  assert.equal(settings.hooks.Stop.length, 1, "no duplicate entry");
  assert.equal(upsertHook(settings, "Stop", "claudelink-stop-hook", cmd, 10), "skipped");
  assert.equal(upsertHook(settings, "UserPromptSubmit", "claudelink-prompt-hook", "'/n/node' '/g/claudelink/bin/prompt-hook.js'", 5), "added");
  assert.equal(settings.hooks.UserPromptSubmit[0].hooks[0].timeout, 5);
});

test("Codex config: only the command lines of [mcp_servers.claudelink] change", () => {
  const launch = { command: "/n/node", args: ["/g/claudelink/bin/server.js"] };
  const before = [
    "model = \"x\"",
    "",
    "[mcp_servers.claudelink]",
    "command = \"claudelink-server\"",
    "",
    "[mcp_servers.claudelink.tools.read_inbox]",
    "approval_mode = \"approve\"",
    "",
    "[mcp_servers.other]",
    "command = \"other\"",
    "",
  ].join("\n");
  const r = rewriteCodexToml(before, launch) as { text: string; changed: boolean };
  assert.ok(r.changed);
  assert.match(r.text, /\[mcp_servers\.claudelink\]\ncommand = "\/n\/node"\nargs = \["\/g\/claudelink\/bin\/server\.js"\]\n/);
  assert.match(r.text, /\[mcp_servers\.claudelink\.tools\.read_inbox\]\napproval_mode = "approve"/, "per-tool settings kept");
  assert.match(r.text, /\[mcp_servers\.other\]\ncommand = "other"/, "other servers kept");
  assert.match(r.text, /^model = "x"/);
  assert.equal((rewriteCodexToml(r.text, launch) as { changed: boolean }).changed, false, "idempotent");
  assert.equal(rewriteCodexToml("[mcp_servers.x]\ncommand = \"y\"\n", launch), null);
  assert.deepEqual(codexLaunch(r.text), launch);
});

test("Claude entries: only ones ClaudeLink wrote are replaced", () => {
  const launch = { command: "/n/node", args: ["/g/claudelink/bin/server.js"] };
  assert.ok(isReplaceableClaudeEntry({ type: "stdio", command: "claudelink-server", args: [], env: {} }));
  assert.ok(isReplaceableClaudeEntry({ command: "claudelink-server" }));
  assert.ok(isReplaceableClaudeEntry({ command: "/old/node", args: ["/old/lib/node_modules/claudelink/bin/server.js"] }));
  assert.ok(!isReplaceableClaudeEntry({ command: "claudelink-server", env: { X: "1" } }), "custom env kept");
  assert.ok(!isReplaceableClaudeEntry({ command: "/my/wrapper.sh", args: [] }));
  assert.ok(sameLaunch({ command: "/n/node", args: ["/g/claudelink/bin/server.js"] }, launch));
  assert.ok(!sameLaunch({ command: "claudelink-server" }, launch));
});

function doctorEnv(home: string, cwd: string, over: Partial<DoctorEnv> = {}): DoctorEnv {
  return {
    home,
    cwd,
    nodeVersion: "24.0.0",
    nodePath: process.execPath,
    baseDir: srcDir,
    loadSqlite: () => {},
    ...over,
  };
}

test("doctor: bare entries warn, a missing Node fails, good ones pass", () => {
  const home = tmp("cl-doc-");
  const cwd = tmp("cl-doc-proj-");
  const server = path.join(repo, "bin", "server.js");
  fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ mcpServers: { claudelink: { command: "claudelink-server", args: [] } } }));
  let r = runDoctor(doctorEnv(home, cwd));
  assert.equal(r.checks.find((c) => c.label === "Claude Code (global)")?.level, "warn");
  assert.ok(r.ok, "a warning alone is not a failure");

  fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ mcpServers: { claudelink: { command: "/gone/v18/bin/node", args: [server] } } }));
  r = runDoctor(doctorEnv(home, cwd));
  assert.equal(r.checks.find((c) => c.label === "Claude Code (global)")?.level, "fail");
  assert.ok(!r.ok);

  fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ mcpServers: { claudelink: { command: process.execPath, args: [server] } } }));
  fs.mkdirSync(path.join(home, ".claude"));
  fs.writeFileSync(
    path.join(home, ".claude", "settings.json"),
    JSON.stringify({
      hooks: {
        Stop: [{ hooks: [{ command: hookCommand("claudelink-stop-hook", srcDir) }] }],
        UserPromptSubmit: [{ hooks: [{ command: "claudelink-prompt-hook" }] }],
      },
    })
  );
  r = runDoctor(doctorEnv(home, cwd));
  assert.equal(r.checks.find((c) => c.label === "Claude Code (global)")?.level, "ok");
  assert.equal(r.checks.find((c) => c.label === "global Stop hook")?.level, "ok");
  assert.equal(r.checks.find((c) => c.label === "global UserPromptSubmit hook")?.level, "warn");
  assert.ok(r.ok);

  r = runDoctor(doctorEnv(home, cwd, { nodeVersion: "18.19.0", loadSqlite: () => { throw new Error("NODE_MODULE_VERSION mismatch"); } }));
  assert.equal(r.checks.find((c) => c.label === "Node")?.level, "fail");
  assert.equal(r.checks.find((c) => c.label === "SQLite addon")?.level, "fail");
});

test("init refuses to replace a .mcp.json it cannot parse, and notes the home folder", { skip: !fs.existsSync(path.join(repo, "dist", "cli.js")) && "run npm run build first" }, () => {
  const home = tmp("cl-init-home-");
  const proj = tmp("cl-init-proj-");
  const broken = '{ "mcpServers": { "other": { "command": "x" } }, }'; // trailing comma
  fs.writeFileSync(path.join(proj, ".mcp.json"), broken);
  const r = spawnSync(process.execPath, [path.join(repo, "dist", "cli.js"), "init"], {
    cwd: proj,
    env: { PATH: BARE_PATH, HOME: home, CLAUDELINK_UI: "off" },
    encoding: "utf8",
  });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(fs.readFileSync(path.join(proj, ".mcp.json"), "utf8"), broken, "file left as it was");
  assert.match(r.stdout, /Refusing to overwrite/);

  const atHome = spawnSync(process.execPath, [path.join(repo, "dist", "cli.js"), "init"], {
    cwd: home,
    env: { PATH: BARE_PATH, HOME: home, CLAUDELINK_UI: "off" },
    encoding: "utf8",
  });
  assert.equal(atHome.status, 0, atHome.stderr);
  assert.match(atHome.stdout, /you are in your home folder/);
  assert.match(atHome.stdout, /Open a NEW terminal window or tab/);
  const written = JSON.parse(fs.readFileSync(path.join(home, ".mcp.json"), "utf8"));
  assert.equal(written.mcpServers.claudelink.command, "claudelink-server", "project file keeps the portable bare name");
});

test("Node path: a PATH link to the same binary wins over the versioned real file (Homebrew)", () => {
  const dir = tmp("cl-node-");
  const cellar = path.join(dir, "Cellar", "node", "25.5.0", "bin");
  const linkDir = path.join(dir, "homebrew", "bin");
  fs.mkdirSync(cellar, { recursive: true });
  fs.mkdirSync(linkDir, { recursive: true });
  const real = path.join(cellar, "node");
  fs.writeFileSync(real, "");
  fs.symlinkSync(real, path.join(linkDir, "node"));
  const other = path.join(dir, "other");
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, "node"), ""); // a different node, earlier on PATH
  const PATH = [other, "relative/bin", linkDir].join(path.delimiter);
  assert.equal(nodeBinary({ PATH }, real), path.join(linkDir, "node"));
  assert.equal(nodeBinary({ PATH: other }, real), real, "no link to it on PATH: the real file");
  assert.equal(nodeBinary({}, real), real);
});

test("Windows paths are recognised as ours", () => {
  assert.ok(isOurHookCommand("'C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\claudelink\\bin\\stop-hook.js'", "claudelink-stop-hook"));
  assert.ok(isReplaceableClaudeEntry({ command: "C:\\node\\node.exe", args: ["C:\\npm\\node_modules\\claudelink\\bin\\server.js"] }));
  assert.ok(!isOurHookCommand("'/x/other/bin/stop-hook.js'", "claudelink-stop-hook"));
});

test("the Command Center recognises servers started either way", () => {
  assert.ok(isServerCommandLine("node /Users/me/.nvm/versions/node/v24/bin/claudelink-server"));
  assert.ok(isServerCommandLine("/opt/homebrew/bin/node /opt/homebrew/lib/node_modules/claudelink/bin/server.js"));
  assert.ok(isServerCommandLine("/n/node /Users/me/Projects/Tools/ClaudeLink/bin/server.js"));
  assert.ok(!isServerCommandLine("node /x/claudelink/bin/stop-hook.js"));
  assert.ok(!isServerCommandLine("node /x/other/bin/server.js"));
  assert.ok(!isServerCommandLine("node /x/claudelink/bin/server.json"));
});

test("Codex config: refuses tables a line edit cannot handle safely", () => {
  const launch = { command: "/n/node", args: ["/g/claudelink/bin/server.js"] };
  const multi = '[mcp_servers.claudelink]\ncommand = "claudelink-server"\nargs = [\n  "--a",\n]\n';
  assert.ok("refused" in (rewriteCodexToml(multi, launch) as object));
  const url = '[mcp_servers.claudelink]\nurl = "http://127.0.0.1:1/mcp"\n';
  assert.ok("refused" in (rewriteCodexToml(url, launch) as object));
  const custom = '[mcp_servers.claudelink]\ncommand = "/Users/me/bin/my-wrapper.sh"\n';
  assert.ok("refused" in (rewriteCodexToml(custom, launch) as object));
  const commented = '[mcp_servers.claudelink] # mine\ncommand = "claudelink-server" # old\n';
  const r = rewriteCodexToml(commented, launch) as { text: string; changed: boolean };
  assert.ok(r.changed);
  assert.deepEqual(codexLaunch(r.text), launch);
  const stale = '[mcp_servers.claudelink]\ncommand = "/old/node"\nargs = ["/g/claudelink/bin/server.js"]\n';
  assert.ok((rewriteCodexToml(stale, launch) as { changed: boolean }).changed, "an older Node of ours is replaced");
});

test("doctor reads literal strings and comments in config.toml, and does not fail on what it cannot read", () => {
  assert.deepEqual(
    codexLaunch("[mcp_servers.claudelink]\r\ncommand = '/n/node' # c\r\nargs = ['/g/claudelink/bin/server.js', \"x\"]\r\n"),
    { command: "/n/node", args: ["/g/claudelink/bin/server.js", "x"] }
  );
  assert.equal(codexLaunch('[mcp_servers.claudelink]\nargs = [\n "a",\n]\n')?.unreadable, true);
});

test("init --codex --global keeps config.toml's mode and writes through a link", { skip: !fs.existsSync(path.join(repo, "dist", "cli.js")) && "run npm run build first" }, () => {
  const home = tmp("cl-codex-home-");
  const dots = tmp("cl-dotfiles-");
  fs.mkdirSync(path.join(home, ".codex"));
  const realToml = path.join(dots, "config.toml");
  fs.writeFileSync(realToml, '[mcp_servers.claudelink]\ncommand = "claudelink-server"\n\n[mcp_servers.claudelink.tools.send]\napproval_mode = "approve"\n', { mode: 0o600 });
  fs.chmodSync(realToml, 0o600);
  const link = path.join(home, ".codex", "config.toml");
  fs.symlinkSync(realToml, link);
  const r = spawnSync(process.execPath, [path.join(repo, "dist", "cli.js"), "init", "--codex", "--global"], {
    cwd: home,
    env: { PATH: BARE_PATH, HOME: home, CLAUDELINK_UI: "off" },
    encoding: "utf8",
  });
  assert.match(r.stdout, /Updated the claudelink command/, r.stdout + r.stderr);
  assert.ok(fs.lstatSync(link).isSymbolicLink(), "link kept");
  assert.equal(fs.statSync(realToml).mode & 0o777, 0o600, "mode kept");
  const text = fs.readFileSync(realToml, "utf8");
  assert.match(text, /approval_mode = "approve"/);
  assert.equal(codexLaunch(text)?.args?.[0], path.join(repo, "bin", "server.js"));
  const backups = fs.readdirSync(path.join(home, ".codex")).filter((f) => f.startsWith("config.toml.bak-"));
  assert.equal(backups.length, 1);
  assert.equal(fs.statSync(path.join(home, ".codex", backups[0])).mode & 0o777, 0o600, "backup mode kept");
});

test("Node path: per-shell fnm and temp folders are never written into configs", () => {
  const dir = tmp("cl-fnm-");
  const real = path.join(dir, "fnm", "node-versions", "v24", "installation", "bin", "node");
  fs.mkdirSync(path.dirname(real), { recursive: true });
  fs.writeFileSync(real, "");
  const shell = path.join(dir, "fnm_multishells", "123_456", "bin");
  fs.mkdirSync(shell, { recursive: true });
  fs.symlinkSync(real, path.join(shell, "node"));
  assert.equal(nodeBinary({ PATH: shell }, real), real);
  const runtime = path.join(dir, "run");
  const rbin = path.join(runtime, "bin");
  fs.mkdirSync(rbin, { recursive: true });
  fs.symlinkSync(real, path.join(rbin, "node"));
  assert.equal(nodeBinary({ PATH: rbin, XDG_RUNTIME_DIR: runtime }, real), real);
  assert.equal(nodeBinary({ PATH: rbin, TMPDIR: runtime + "/" }, real), real);
});

test("Codex config: a Windows entry ClaudeLink wrote is recognised as ours", () => {
  const launch = { command: "C:\\node\\node.exe", args: ["C:\\npm\\node_modules\\claudelink\\bin\\server.js"] };
  const toml = '[mcp_servers.claudelink]\ncommand = "C:\\\\old\\\\node.exe"\nargs = ["C:\\\\npm\\\\node_modules\\\\claudelink\\\\bin\\\\server.js"]\n';
  const r = rewriteCodexToml(toml, launch) as { changed?: boolean; refused?: string };
  assert.equal(r.refused, undefined);
  assert.ok(r.changed);
});

test("this installation's own scripts are recognised whatever the folder is called", () => {
  // CI and git clones may use any folder name; the doctor and the installer
  // must still see their own hook and server entries as ours.
  const own = hookCommand("claudelink-stop-hook");
  assert.ok(isOurHookCommand(own, "claudelink-stop-hook"));
  assert.ok(isReplaceableClaudeEntry({ command: "/x/node", args: [binScriptPath("claudelink-server")] }));
  assert.ok(!isOurHookCommand("'/x/node' '/elsewhere/bin/stop-hook.js'", "claudelink-stop-hook"));
});
