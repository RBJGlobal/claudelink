// Tests for the usage proxy's launchd supervision and its lock handling.
// Nothing here calls launchctl or writes outside a temporary folder: the
// launchctl runner is a fake that records its calls.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import net from "net";
import {
  buildAgentPlist,
  parseAgentProgram,
  parseAgentState,
  installAgent,
  removeAgent,
  agentPlistPath,
  agentPathProblem,
  supervisionSupported,
  stableNodePath,
  lastStartFailure,
  SUPERVISED_ENV,
  type SupervisorEnv,
  type Launchctl,
} from "../src/proxy-supervisor.js";
import { removeLockIfOwned, writeLockAtomic, startUsageProxy } from "../src/usage-proxy.js";

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "cl-sup-"));
}

function fakeEnv(dir: string, loadedInitially = false) {
  const calls: string[][] = [];
  let loaded = loadedInitially;
  const launchctl: Launchctl = (args) => {
    calls.push(args);
    if (args[0] === "print") {
      return loaded
        ? { status: 0, stdout: "\tstate = running\n\truns = 3\n\tpid = 4242\n\tlast terminating signal = Killed: 9\n", stderr: "" }
        : { status: 113, stdout: "", stderr: "Could not find service" };
    }
    if (args[0] === "bootstrap") loaded = true;
    if (args[0] === "bootout") loaded = false;
    return { status: 0, stdout: "", stderr: "" };
  };
  const env: SupervisorEnv = { label: "test.claudelink.proxy", agentDir: dir, uid: 501, launchctl, sleep: () => {} };
  return { env, calls, isLoaded: () => loaded };
}

const spec = { nodePath: "/opt/node/bin/node", proxyPath: "/pkg/dist/usage-proxy.js", port: 8788, logPath: "/home/u/.claudelink/quota-proxy.log" };

test("plist: unconditional KeepAlive, RunAtLoad, throttle, log paths, supervised flag", () => {
  const p = buildAgentPlist({ ...spec, label: "x.y" });
  assert.match(p, /<key>KeepAlive<\/key>\s*<true\/>/, "KeepAlive must be unconditional (SIGTERM exits 0)");
  assert.doesNotMatch(p, /SuccessfulExit/);
  assert.match(p, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.match(p, /<key>ThrottleInterval<\/key>\s*<integer>5<\/integer>/);
  assert.match(p, /<key>StandardErrorPath<\/key>\s*<string>\/home\/u\/\.claudelink\/quota-proxy\.log<\/string>/);
  assert.match(p, new RegExp(`<key>${SUPERVISED_ENV}</key>\\s*<string>launchd</string>`));
});

test("plist: paths are XML-escaped and read back unchanged", () => {
  const odd = { ...spec, nodePath: "/Users/a&b/<n>/node", proxyPath: "/p/'q\"/usage-proxy.js", label: "x" };
  const p = buildAgentPlist(odd);
  assert.ok(!p.includes("a&b/"), "raw ampersand must not appear");
  assert.deepEqual(parseAgentProgram(p), { nodePath: odd.nodePath, proxyPath: odd.proxyPath, port: 8788 });
});

test("parseAgentState reads pid, runs and a terminating signal", () => {
  const st = parseAgentState("\truns = 2\n\tpid = 99\n\tlast terminating signal = Terminated: 15\n\tlast exit code = 0\n");
  assert.deepEqual(st, { pid: 99, runs: 2, lastExit: "signal Terminated: 15" });
  assert.deepEqual(parseAgentState("\tlast exit code = (never exited)\n"), { pid: null, runs: null, lastExit: "(never exited)" });
});

test("install writes the plist and bootstraps; reinstall boots out first", () => {
  const dir = tmpDir();
  const f = fakeEnv(dir);
  assert.deepEqual(installAgent(f.env, spec), { ok: true });
  assert.ok(fs.existsSync(agentPlistPath(f.env)));
  assert.ok(f.isLoaded());
  assert.ok(!f.calls.some((c) => c[0] === "bootout"), "nothing to boot out on a first install");
  assert.deepEqual(f.calls.find((c) => c[0] === "bootstrap"), ["bootstrap", "gui/501", agentPlistPath(f.env)]);

  f.calls.length = 0;
  assert.deepEqual(installAgent(f.env, { ...spec, port: 9999 }), { ok: true });
  const order = f.calls.map((c) => c[0]).filter((c) => c !== "print");
  assert.deepEqual(order, ["bootout", "enable", "bootstrap"]);
  assert.equal(parseAgentProgram(fs.readFileSync(agentPlistPath(f.env), "utf-8"))?.port, 9999);
});

test("remove boots out BEFORE deleting the plist, so launchd cannot restart it", () => {
  const dir = tmpDir();
  const f = fakeEnv(dir);
  installAgent(f.env, spec);
  f.calls.length = 0;
  assert.deepEqual(removeAgent(f.env), { wasInstalled: true, stillLoaded: false });
  assert.ok(f.calls.some((c) => c[0] === "bootout"));
  assert.ok(!fs.existsSync(agentPlistPath(f.env)));
  assert.ok(!f.isLoaded());
  assert.deepEqual(removeAgent(f.env), { wasInstalled: false, stillLoaded: false });
});

test("install reports a failed bootstrap", () => {
  const dir = tmpDir();
  const env: SupervisorEnv = {
    label: "t",
    agentDir: dir,
    uid: 501,
    launchctl: (a) => (a[0] === "bootstrap" ? { status: 5, stdout: "", stderr: "Bootstrap failed: 5" } : { status: 113, stdout: "", stderr: "" }),
    sleep: () => {},
  };
  assert.deepEqual(installAgent(env, spec), { ok: false, error: "Bootstrap failed: 5" });
});

test("install retries a bootstrap that fails right after a bootout", () => {
  const dir = tmpDir();
  let loaded = false;
  let tries = 0;
  const env: SupervisorEnv = {
    label: "t",
    agentDir: dir,
    uid: 501,
    sleep: () => {},
    launchctl: (a) => {
      if (a[0] === "print") return loaded ? { status: 0, stdout: "\tpid = 7\n", stderr: "" } : { status: 113, stdout: "", stderr: "" };
      if (a[0] === "bootstrap") {
        tries++;
        if (tries < 3) return { status: 5, stdout: "", stderr: "Bootstrap failed: 5: Input/output error" };
        loaded = true;
      }
      return { status: 0, stdout: "", stderr: "" };
    },
  };
  assert.deepEqual(installAgent(env, spec), { ok: true });
  assert.equal(tries, 3);
});

test("remove reports a bootout that did not unload the job", () => {
  const dir = tmpDir();
  const env: SupervisorEnv = {
    label: "t",
    agentDir: dir,
    uid: 501,
    launchctl: (a) =>
      a[0] === "print"
        ? { status: 0, stdout: "\tpid = 7\n", stderr: "" }
        : a[0] === "bootout"
          ? { status: 1, stdout: "", stderr: "Boot-out failed: 1" }
          : { status: 0, stdout: "", stderr: "" },
  };
  fs.writeFileSync(agentPlistPath(env), "x");
  const r = removeAgent(env);
  assert.equal(r.stillLoaded, true);
  assert.equal(r.error, "Boot-out failed: 1");
});

test("stableNodePath prefers a stable link to the same binary", () => {
  const dir = tmpDir();
  const real = path.join(dir, "Cellar", "node", "1.2.3", "bin", "node");
  fs.mkdirSync(path.dirname(real), { recursive: true });
  fs.writeFileSync(real, "");
  const link = path.join(dir, "bin-node");
  fs.symlinkSync(real, link);
  const other = path.join(dir, "other-node");
  fs.writeFileSync(other, "");
  assert.equal(stableNodePath(real, [other, link]), link);
  assert.equal(stableNodePath(real, [other]), real);
  assert.equal(stableNodePath(path.join(dir, "missing"), [link]), path.join(dir, "missing"));
});

test("lastStartFailure returns the failure only if no start followed it", () => {
  const dir = tmpDir();
  const log = path.join(dir, "p.log");
  fs.writeFileSync(log, "[t1] usage-proxy: listening on 127.0.0.1:8788 → x\n[t2] usage-proxy: failed to start: listen EADDRINUSE: address already in use 127.0.0.1:8788\n");
  assert.match(lastStartFailure(log) ?? "", /EADDRINUSE/);
  fs.appendFileSync(log, "[t3] usage-proxy: listening on 127.0.0.1:8788 → x\n");
  assert.equal(lastStartFailure(log), null);
  assert.equal(lastStartFailure(path.join(dir, "none.log")), null);
});

test("agentPathProblem flags a node path that no longer exists", () => {
  const dir = tmpDir();
  const f = fakeEnv(dir);
  const proxy = path.join(dir, "usage-proxy.js");
  fs.writeFileSync(proxy, "");
  installAgent(f.env, { ...spec, nodePath: process.execPath, proxyPath: proxy });
  assert.equal(agentPathProblem(f.env), null);
  installAgent(f.env, { ...spec, nodePath: path.join(dir, "gone", "node"), proxyPath: proxy });
  assert.match(agentPathProblem(f.env) ?? "", /node is no longer at/);
});

test("supervision only on macOS", () => {
  assert.equal(supervisionSupported("darwin"), true);
  assert.equal(supervisionSupported("linux"), false);
});

test("lock: removed only by the process it names", () => {
  const dir = tmpDir();
  const lock = path.join(dir, "quota-proxy.lock");
  writeLockAtomic(lock, { pid: 222, port: 8788, startedAt: "t" });
  assert.equal(removeLockIfOwned(lock, 111), false, "a dying predecessor must not remove its successor's lock");
  assert.ok(fs.existsSync(lock));
  assert.equal(removeLockIfOwned(lock, 222), true);
  assert.ok(!fs.existsSync(lock));
  assert.equal(removeLockIfOwned(lock, 222), false);
});

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });
}

test("proxy survives a malformed request and keeps serving", async () => {
  const port = await freePort();
  const h = await startUsageProxy({ port });
  try {
    await new Promise<void>((resolve) => {
      const sock = net.connect(port, "127.0.0.1", () => sock.end("THIS IS NOT HTTP\r\n\r\n"));
      sock.on("close", () => resolve());
      sock.on("error", () => resolve());
    });
    // Still accepting connections afterwards.
    await new Promise<void>((resolve, reject) => {
      const sock = net.connect(port, "127.0.0.1", () => {
        sock.destroy();
        resolve();
      });
      sock.on("error", reject);
    });
    assert.equal(typeof h.stats().requests, "number");
  } finally {
    h.close();
  }
});
