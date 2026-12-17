// Pins the osascript rules that keep the Command Center from leaking
// window-server ports: a call past its soft limit is abandoned but NOT
// killed, a second call with the same key waits for the first to exit,
// only a call past the hard limit is killed, and keystroke results keep
// their contract (abandoned -> "unknown", busy -> "fail"). Also pins the
// Recovery Watcher read gate and the batched-read parser.

import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

// Keep log writes out of the real ~/.claudelink: modules read HOME at import.
const home = fs.mkdtempSync(path.join(os.tmpdir(), "claudelink-osa-"));
fs.mkdirSync(path.join(home, ".claudelink"), { recursive: true });
process.env.HOME = home;

// The runner's time-limit timers are unref'd on purpose (they must never keep
// the Command Center alive), and the fake child processes below hold nothing
// open. Node 20 and 22 cancel a test whose event loop drains while it awaits,
// so keep the loop alive for the length of this file.
const keepAlive = setInterval(() => {}, 1000);
after(() => clearInterval(keepAlive));

type Fake = EventEmitter & {
  stdout: PassThrough;
  stderr: PassThrough;
  kills: string[];
  kill: (sig?: string) => boolean;
  finish: (code: number, out?: string) => void;
};

function makeFake(): Fake {
  const f = new EventEmitter() as Fake;
  f.stdout = new PassThrough();
  f.stderr = new PassThrough();
  f.kills = [];
  f.kill = (sig = "SIGTERM") => {
    f.kills.push(sig);
    setImmediate(() => f.emit("close", null));
    return true;
  };
  f.finish = (code, out = "") => {
    if (out) f.stdout.write(out);
    setImmediate(() => f.emit("close", code));
  };
  return f;
}

async function load() {
  const osa = await import("../src/osascript.js");
  osa.__setOsaTestConfig({ logPath: path.join(home, ".claudelink", "osascript.log"), hardLimitMs: 120_000 });
  return osa;
}

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

test("a call past its soft limit is abandoned, not killed, and holds its key until it exits", async () => {
  const osa = await load();
  const fakes: Fake[] = [];
  osa.__setOsaSpawnForTests(() => {
    const f = makeFake();
    fakes.push(f);
    return f as any;
  });
  try {
    const r = await osa.runOsascript("x", { label: "t1", softLimitMs: 20, key: "k1" });
    assert.equal(r.kind, "abandoned");
    assert.deepEqual(fakes[0].kills, [], "never killed at the soft limit");
    assert.equal(osa.osaKeyBusy("k1"), true);
    const second = await osa.runOsascript("x", { label: "t1", softLimitMs: 20, key: "k1" });
    assert.equal(second.kind, "busy", "same key waits for the first call to exit");
    assert.equal(fakes.length, 1, "no second osascript launched");
    fakes[0].finish(0);
    await tick();
    assert.equal(osa.osaKeyBusy("k1"), false);
    const third = osa.runOsascript("x", { label: "t1", softLimitMs: 1000, key: "k1" });
    await tick();
    fakes[1].finish(0, "done\n");
    assert.deepEqual(await third, { kind: "ok", stdout: "done\n" });
    const log = fs.readFileSync(path.join(home, ".claudelink", "osascript.log"), "utf8");
    assert.match(log, /abandoned label=t1 key=k1/);
    assert.match(log, /finished-late label=t1 key=k1 code=0/);
  } finally {
    osa.__setOsaSpawnForTests(null);
  }
});

test("only a call past the hard limit is killed", async () => {
  const osa = await load();
  osa.__setOsaTestConfig({ hardLimitMs: 60 });
  const fakes: Fake[] = [];
  osa.__setOsaSpawnForTests(() => {
    const f = makeFake();
    fakes.push(f);
    return f as any;
  });
  try {
    const r = await osa.runOsascript("x", { label: "t2", softLimitMs: 10 });
    assert.equal(r.kind, "abandoned");
    assert.deepEqual(fakes[0].kills, []);
    await tick(120);
    assert.deepEqual(fakes[0].kills, ["SIGKILL"]);
    await tick();
    assert.equal(osa.osaKeyBusy("t2"), false, "key released after the kill");
  } finally {
    osa.__setOsaSpawnForTests(null);
    osa.__setOsaTestConfig({ hardLimitMs: 120_000 });
  }
});

test("at most MAX_IN_FLIGHT osascripts run at once", async () => {
  const osa = await load();
  const fakes: Fake[] = [];
  osa.__setOsaSpawnForTests(() => {
    const f = makeFake();
    fakes.push(f);
    return f as any;
  });
  try {
    const running = [];
    for (let i = 0; i < osa.MAX_IN_FLIGHT; i++) {
      running.push(osa.runOsascript("x", { label: "t3", softLimitMs: 5000, key: `t3-${i}` }));
    }
    const extra = await osa.runOsascript("x", { label: "t3", softLimitMs: 5000, key: "t3-extra" });
    assert.equal(extra.kind, "busy");
    assert.equal(fakes.length, osa.MAX_IN_FLIGHT);
    fakes.forEach((f, i) => f.finish(i === 0 ? 1 : 0));
    const out = await Promise.all(running);
    assert.equal(out[0].kind, "error");
    assert.equal(out[1].kind, "ok");
  } finally {
    osa.__setOsaSpawnForTests(null);
  }
});

test("injectKeystrokeAsync keeps the result contract", async () => {
  const osa = await load();
  const { injectKeystrokeAsync } = await import("../src/scheduler.js");
  const fakes: Fake[] = [];
  osa.__setOsaSpawnForTests(() => {
    const f = makeFake();
    fakes.push(f);
    return f as any;
  });
  const c = { id: "a", role: "fixture", tty: "/dev/ttys990", terminal_app: "iterm2", pane_id: null, pid: 1 };
  try {
    // Still running after the soft limit: may have typed -> "unknown".
    assert.equal(await injectKeystrokeAsync(c, "hi", 20), "unknown");
    assert.deepEqual(fakes[0].kills, []);
    // Same terminal while the first is still running: nothing typed -> "fail".
    assert.equal(await injectKeystrokeAsync(c, "hi", 20), "fail");
    assert.equal(fakes.length, 1);
    fakes[0].finish(0);
    await tick();
    const ok = injectKeystrokeAsync(c, "hi", 1000);
    await tick();
    fakes[1].finish(0);
    assert.equal(await ok, "ok");
    const bad = injectKeystrokeAsync(c, "hi", 1000);
    await tick();
    fakes[2].finish(1);
    assert.equal(await bad, "fail");
    // Unsupported terminal never launches osascript.
    assert.equal(await injectKeystrokeAsync({ ...c, terminal_app: "terminal" }, "hi"), "skip");
    assert.equal(fakes.length, 3);
  } finally {
    osa.__setOsaSpawnForTests(null);
  }
});

test("read gate: working terminals are not read; quiet ones once, then every 10 min", async () => {
  const rw = await import("../src/recovery-watcher.js");
  const st = rw.newGateState();
  const now = 10_000_000;
  const working = { mtimeMs: now - 30_000, size: 100, tailError: false };
  assert.equal(rw.readGate(st, working, now).read, false);
  const quiet = { mtimeMs: now - 5 * 60_000, size: 100, tailError: false };
  assert.equal(rw.readGate(st, quiet, now).read, true);
  rw.afterRead(st, "screen", false, true, now, 300_000);
  assert.equal(rw.readGate(st, quiet, now + 300_000).read, false, "already read this quiet spell");
  assert.equal(rw.readGate(st, quiet, now + rw.SAFETY_REREAD_MS).read, true, "safety re-read");
  // New activity resets the spell: once it is quiet again it is read again.
  const later = now + rw.SAFETY_REREAD_MS;
  rw.afterRead(st, "screen", false, true, later, 300_000);
  const quiet2 = { mtimeMs: later + 60_000, size: 200, tailError: false };
  assert.equal(rw.readGate(st, quiet2, later + 90_000).read, false, "working");
  assert.equal(rw.readGate(st, quiet2, later + 60_000 + rw.ACTIVE_MS).read, true);
});

test("read gate: a transcript ending in an error is read at once and every tick while the screen shows it", async () => {
  const rw = await import("../src/recovery-watcher.js");
  const st = rw.newGateState();
  const now = 10_000_000;
  const err = { mtimeMs: now - 1000, size: 300, tailError: true };
  assert.equal(rw.readGate(st, err, now).read, true);
  rw.afterRead(st, "API Error", true, true, now, 300_000);
  assert.equal(rw.readGate(st, err, now + 300_000).read, true);
  // Screen no longer shows an error: back off to the safety re-read.
  rw.afterRead(st, "clean", false, true, now + 300_000, 300_000);
  assert.equal(rw.readGate(st, err, now + 600_000).read, false);
});

test("read gate: no transcript backs off while the screen stays the same", async () => {
  const rw = await import("../src/recovery-watcher.js");
  const st = rw.newGateState();
  const iv = 60_000;
  let now = 1_000_000;
  const reads: number[] = [];
  for (let i = 0; i < 60; i++) {
    if (rw.readGate(st, null, now).read) {
      reads.push(i);
      rw.afterRead(st, "same screen", false, false, now, iv);
    }
    now += iv;
  }
  // Ticks read: 0, 1, 2, 4, 8, 16, then every 10 min: 10 of 60.
  assert.deepEqual(reads, [0, 1, 2, 4, 8, 16, 26, 36, 46, 56]);
  // A changed screen resets the back-off.
  rw.afterRead(st, "new screen", false, false, now, iv);
  assert.equal(rw.readGate(st, null, now + iv).read, true);
});

test("transcriptSignal sees an API error or an auto-mode stop as the last entry", async () => {
  const rw = await import("../src/recovery-watcher.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claudelink-tsig-"));
  const f = path.join(dir, "t.jsonl");
  const line = (o: object) => JSON.stringify(o) + "\n";
  fs.writeFileSync(
    f,
    line({ type: "user", message: { content: "go" } }) +
      line({ type: "assistant", isApiErrorMessage: true, message: { content: [{ type: "text", text: "API Error: 529" }] } }) +
      line({ type: "system", subtype: "turn_duration" })
  );
  assert.equal(rw.transcriptSignal(f)!.tailError, true);
  fs.appendFileSync(f, line({ type: "user", message: { content: "continue" } }));
  assert.equal(rw.transcriptSignal(f)!.tailError, false);
  fs.appendFileSync(
    f,
    line({
      type: "user",
      message: { content: [{ type: "tool_result", content: "The classifier gave no verdict, so auto mode cannot determine the safety of Bash." }] },
    })
  );
  assert.equal(rw.transcriptSignal(f)!.tailError, true);
  assert.equal(rw.transcriptSignal(path.join(dir, "missing.jsonl")), null);
  assert.equal(rw.transcriptSignal(null), null);
});

test("parseItermTails splits one batched read per tty and keeps the last 1500 chars", async () => {
  const rw = await import("../src/recovery-watcher.js");
  const F = String.fromCharCode(30);
  const R = String.fromCharCode(31);
  const raw = `/dev/ttys001${F}${"a".repeat(2000)}tail1${R}/dev/ttys002${F}short${R}\n`;
  const m = rw.parseItermTails(raw);
  assert.equal(m.size, 2);
  assert.equal(m.get("/dev/ttys001")!.length, 1500);
  assert.ok(m.get("/dev/ttys001")!.endsWith("tail1"));
  assert.equal(m.get("/dev/ttys002"), "short");
  const script = rw.itermTailsScript(["/dev/ttys001", 'bad"tty']);
  assert.match(script, /set d to \(character id 30\)\nset r to \(character id 31\)/);
  assert.ok(script.indexOf("character id") < script.indexOf('tell application "iTerm2"'));
  assert.ok(script.includes('"bad\\"tty"'));
});

test("osaCanStart, notifications share one slot, and the sync keystroke refuses a busy terminal", async () => {
  const osa = await load();
  const { injectKeystroke } = await import("../src/scheduler.js");
  const fakes: Fake[] = [];
  osa.__setOsaSpawnForTests(() => {
    const f = makeFake();
    fakes.push(f);
    return f as any;
  });
  const c = { id: "a", role: "fixture", tty: "/dev/ttys991", terminal_app: "iterm2", pane_id: null, pid: 1 };
  try {
    const p = osa.runOsascript("x", { label: "keystroke", softLimitMs: 5000, key: `tty:${c.tty}` });
    assert.equal(osa.osaCanStart(`tty:${c.tty}`), false);
    assert.equal(osa.osaCanStart("tty:/dev/ttys992"), true);
    // The sync path must not type while the async one for that terminal runs.
    assert.equal(injectKeystroke(c, "hi"), "fail");
    // Notifications: the second one finds the single slot taken.
    osa.notifyAsync("one", "t");
    osa.notifyAsync("two", "t");
    if (process.platform === "darwin") assert.equal(fakes.length, 2, "one keystroke + one notification");
    fakes.forEach((f) => f.finish(0));
    await p;
    await tick();
    assert.equal(osa.osaCanStart(`tty:${c.tty}`), true);
  } finally {
    osa.__setOsaSpawnForTests(null);
  }
});

test("an incident is over only when the transcript moved on to a normal assistant reply", async () => {
  const rw = await import("../src/recovery-watcher.js");
  const st = rw.newGateState();
  const now = 50_000_000;
  const first = { mtimeMs: now - 600_000, size: 10, tailError: true, assistantOk: false };
  assert.equal(rw.readGate(st, first, now).changed, false, "first look is not a change");
  const userOnly = { mtimeMs: now - 1000, size: 20, tailError: false, assistantOk: false };
  const g1 = rw.readGate(st, userOnly, now);
  assert.equal(g1.changed, true);
  assert.equal(rw.incidentOver(g1.changed, userOnly), false, "the typed recovery message alone is not enough");
  const answered = { mtimeMs: now, size: 30, tailError: false, assistantOk: true };
  const g2 = rw.readGate(st, answered, now);
  assert.equal(rw.incidentOver(g2.changed, answered), true);
  assert.equal(rw.incidentOver(rw.readGate(st, answered, now).changed, answered), false, "no change, no reset");
});

test("transcriptSignal skips a first line cut off by the tail window", async () => {
  const rw = await import("../src/recovery-watcher.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claudelink-tsig2-"));
  const f = path.join(dir, "t.jsonl");
  // A huge first entry so the 128 KB window starts in the middle of it.
  const big = JSON.stringify({ type: "assistant", isApiErrorMessage: true, message: { content: "x".repeat(200_000) } });
  fs.writeFileSync(f, big + "\n" + JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "fine" }] } }) + "\n");
  const s = rw.transcriptSignal(f)!;
  assert.equal(s.tailError, false);
  assert.equal(s.assistantOk, true);
});

test("an agent registered without terminal_app is looked up in iTerm2 by tty, and the answer is cached", async () => {
  const osa = await load();
  const sch = await import("../src/scheduler.js");
  const fakes: Fake[] = [];
  const scripts: string[] = [];
  osa.__setOsaSpawnForTests((args: string[]) => {
    scripts.push(args[1]);
    const f = makeFake();
    fakes.push(f);
    return f as any;
  });
  try {
    const cache = new Map();
    const codex = { id: "a", role: "Codex seat", tty: "/dev/ttys014", terminal_app: null, pane_id: null, pid: 1 };
    const now = 1_000_000;

    // A stored terminal_app wins with no lookup.
    assert.equal(await sch.resolveTerminalApp({ ...codex, terminal_app: "tmux" }, cache, now), "tmux");
    assert.equal(fakes.length, 0);

    // NULL: one lookup, keyed to the terminal, matched by tty.
    const p = sch.resolveTerminalApp(codex, cache, now);
    await tick();
    assert.equal(fakes.length, 1);
    assert.match(scripts[0], /tty of s\) is "\/dev\/ttys014"/);
    fakes[0].finish(0, "iterm2\n");
    assert.equal(await p, "iterm2");

    // Positive answer reused: no second osascript, even much later.
    assert.equal(await sch.resolveTerminalApp(codex, cache, now + 3_600_000), "iterm2");
    assert.equal(fakes.length, 1);

    // Negative answer for another tty: cached until the retry window passes.
    const other = { ...codex, tty: "/dev/ttys020" };
    const n1 = sch.resolveTerminalApp(other, cache, now);
    await tick();
    fakes[1].finish(0, "\n");
    assert.equal(await n1, null);
    assert.equal(await sch.resolveTerminalApp(other, cache, now + sch.TTY_LOOKUP_RETRY_MS - 1), null);
    assert.equal(fakes.length, 2, "no lookup inside the retry window");
    const n2 = sch.resolveTerminalApp(other, cache, now + sch.TTY_LOOKUP_RETRY_MS);
    await tick();
    assert.equal(fakes.length, 3, "looked up again after the retry window");
    fakes[2].finish(1);
    assert.equal(await n2, null, "an osascript error counts as not found");

    // The same tty under a different agent id (re-registration, reused
    // tty) is looked up afresh.
    const n3 = sch.resolveTerminalApp({ ...codex, id: "b" }, cache, now);
    await tick();
    assert.equal(fakes.length, 4, "a new agent on the same tty is looked up again");
    fakes[3].finish(0, "\n");
    assert.equal(await n3, null);

    // A lookup past its soft limit is reported pending and not cached.
    const slow = { ...codex, id: "c", tty: "/dev/ttys021" };
    const pending = sch.resolveTerminalApp(slow, cache, now, 20);
    await tick();
    assert.equal(fakes.length, 5);
    assert.equal(await pending, sch.LOOKUP_PENDING);
    assert.equal(await sch.resolveTerminalApp(slow, cache, now, 20), sch.LOOKUP_PENDING, "busy while the first one runs");
    assert.equal(fakes.length, 5, "no second osascript for a busy terminal");
    fakes[4].finish(0, "iterm2\n");
    await tick();
    const again = sch.resolveTerminalApp(slow, cache, now);
    await tick();
    assert.equal(fakes.length, 6, "not cached, so looked up again");
    fakes[5].finish(0, "iterm2\n");
    assert.equal(await again, "iterm2");

    // No tty: nothing to look up.
    assert.equal(await sch.resolveTerminalApp({ ...codex, tty: "" }, cache, now), null);
    assert.equal(fakes.length, 6);
  } finally {
    osa.__setOsaSpawnForTests(null);
  }
});

test("the keystroke script sends Enter as a separate write half a second after the text", async () => {
  const sch = await import("../src/scheduler.js");
  const s = sch.itermKeystrokeScript("/dev/ttys014", "check for updates");
  const textAt = s.indexOf('write text "check for updates" without newline');
  const delayAt = s.indexOf(`delay ${sch.KEYSTROKE_ENTER_DELAY_S}`);
  const enterAt = s.indexOf("write text cr without newline");
  assert.ok(textAt > 0 && delayAt > textAt && enterAt > delayAt, "text, then delay, then Enter");
  assert.ok(sch.KEYSTROKE_ENTER_DELAY_S >= 0.3, "long enough that Codex does not treat Enter as part of a paste");
});
