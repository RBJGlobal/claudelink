// Pins the time limits on transcript reads (src/line-scan.ts) added after the
// 2026-12-05 Command Center hang: a read that never ends must settle, must not
// change its caller's state afterwards, and a read cut off part way must
// resume to the same result as one full read. Also pins SIGTERM exiting the
// Command Center and the ui.log rotation.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { spawn } from "node:child_process";
import { scanLines, withTimeLimit, TimeLimitError } from "../src/line-scan.js";
import { latestTurnEconomics, armGate, tickStallLimitMs } from "../src/context-watcher.js";
import { openUILog } from "../src/ui-launcher.js";

const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), p));

test("scanLines settles on a stream that never ends, and stops calling onLine", async () => {
  const stream = new PassThrough();
  stream.write("a\nb\nc\n");
  const seen: string[] = [];
  const t0 = Date.now();
  await assert.rejects(
    scanLines("never.jsonl", (l) => seen.push(l), {
      limitMs: 50,
      label: "test",
      openStream: () => stream,
    }),
    (e: any) => e instanceof TimeLimitError && /never\.jsonl/.test(e.message)
  );
  assert.ok(Date.now() - t0 < 2000, "settled within the limit");
  assert.deepEqual(seen, ["a", "b", "c"]);
  assert.ok(stream.destroyed, "stream destroyed after the time limit");
  // Nothing more reaches onLine after the limit.
  try {
    stream.write("d\n");
  } catch {
    /* destroyed stream may throw */
  }
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(seen, ["a", "b", "c"]);
});

test("scanLines rejects on a stream error instead of hanging", async () => {
  const stream = new PassThrough();
  setTimeout(() => stream.destroy(new Error("boom")), 10);
  await assert.rejects(
    scanLines("err.jsonl", () => {}, { limitMs: 5000, label: "test", openStream: () => stream }),
    /boom/
  );
});

test("withTimeLimit rejects a promise that never settles", async () => {
  await assert.rejects(
    withTimeLimit(new Promise(() => {}), 30, "never"),
    (e: any) => e instanceof TimeLimitError
  );
  assert.equal(await withTimeLimit(Promise.resolve(7), 1000, "ok"), 7);
});

// One usage line per large filler block. With at most 20 usage lines every
// one of them is inside recentTs (which keeps the last 20), so a line folded
// twice or skipped changes turnsPerHour or lastTurnTs.
function writeBigTranscript(f: string, turns: number, padBytes = 60_000): void {
  const filler = JSON.stringify({ type: "user", pad: "x".repeat(padBytes) }) + "\n";
  let out = "";
  for (let i = 0; i < turns; i++) {
    const ts = new Date(Date.UTC(2026, 11, 5, 10, 0, 0) + i * 37_000 + (i % 3) * 1000).toISOString();
    out += filler;
    out +=
      JSON.stringify({
        type: "assistant",
        timestamp: ts,
        message: { model: "claude-opus-5-5", usage: { input_tokens: 1000 + i, output_tokens: 1 } },
      }) + "\n";
  }
  fs.writeFileSync(f, out);
}

test("econ read cut off by its limit resumes to the same result as one full read", async () => {
  const dir = tmp("claudelink-scanlimit-");
  const a = path.join(dir, "a.jsonl");
  writeBigTranscript(a, 18, 300_000);
  const b = path.join(dir, "b.jsonl");
  fs.copyFileSync(a, b);

  let timeouts = 0;
  let resumed: Awaited<ReturnType<typeof latestTurnEconomics>> = null;
  for (let i = 0; i < 5000; i++) {
    try {
      resumed = await latestTurnEconomics(a, 1);
      break;
    } catch (e) {
      assert.ok(e instanceof TimeLimitError);
      timeouts++;
    }
  }
  assert.ok(timeouts > 0, "the 1 ms limit cut the read at least once");
  const full = await latestTurnEconomics(b);
  assert.ok(resumed && full);
  assert.deepEqual(resumed, full);
  assert.equal(full!.contextTokens, 1017);
  assert.ok(full!.turnsPerHour > 0);
});

test("a second call after a timed-out read goes through (no stuck per-file slot)", async () => {
  const dir = tmp("claudelink-scanlimit-");
  const f = path.join(dir, "t.jsonl");
  writeBigTranscript(f, 40);
  await assert.rejects(latestTurnEconomics(f, 1), (e: any) => e instanceof TimeLimitError);
  const r = await latestTurnEconomics(f, 30_000);
  assert.equal(r!.contextTokens, 1039);
});

test("callers on the same file share one scan's outcome (no queue of scans)", async () => {
  const dir = tmp("claudelink-scanlimit-");
  const f = path.join(dir, "t.jsonl");
  writeBigTranscript(f, 10, 300_000);
  // First call starts a scan with a 1 ms limit; the second arrives while it
  // runs and must get the same TimeLimitError, not start its own 30 s scan.
  const first = latestTurnEconomics(f, 1);
  const second = latestTurnEconomics(f, 30_000);
  await assert.rejects(first, (e: any) => e instanceof TimeLimitError);
  await assert.rejects(second, (e: any) => e instanceof TimeLimitError);
  const r = await latestTurnEconomics(f, 30_000);
  assert.equal(r!.contextTokens, 1009);
});

test("armGate throws TimeLimitError past its limit (callers then act on nothing)", async () => {
  const dir = tmp("claudelink-scanlimit-");
  const f = path.join(dir, "t.jsonl");
  writeBigTranscript(f, 80);
  await assert.rejects(armGate(f, null, 1), (e: any) => e instanceof TimeLimitError);
  const ok = await armGate(f, null, 30_000);
  assert.equal(ok.latestType, "assistant");
});

test("stall bound covers every read hitting its limit", () => {
  assert.equal(tickStallLimitMs(0), 5 * 60_000);
  assert.ok(tickStallLimitMs(11) > 11 * 95_000);
});

test("openUILog appends and moves a log over 5 MB to ui.log.1", () => {
  const dir = tmp("claudelink-uilog-");
  const log = path.join(dir, "ui.log");
  fs.writeFileSync(log, "x".repeat(5 * 1024 * 1024 + 1));
  const fd = openUILog(log);
  assert.notEqual(fd, null);
  fs.writeSync(fd!, "fresh\n");
  fs.closeSync(fd!);
  assert.equal(fs.readFileSync(log, "utf8"), "fresh\n");
  assert.equal(fs.statSync(log + ".1").size, 5 * 1024 * 1024 + 1);
  assert.equal(openUILog(path.join(dir, "missing-dir", "ui.log")), null);
});

// Smoke test only: it cannot reproduce the 2026-12-06 case where SIGTERM did
// not end a stuck process. It pins that the handler still exits 0 with work
// pending.
test("SIGTERM still ends the Command Center (smoke)", async () => {
  const dir = tmp("claudelink-sigterm-");
  const script = path.join(dir, "run.ts");
  const src = path.resolve(__dirname, "../src/ui-server.ts");
  fs.writeFileSync(
    script,
    `process.env.CLAUDELINK_DB_PATH = ${JSON.stringify(path.join(dir, "nexus.db"))};\n` +
      `process.env.CLAUDELINK_UI_NO_SERVICES = "1";\n` +
      `const { startUIServer } = require(${JSON.stringify(src)});\n` +
      `const s = startUIServer(0);\n` +
      `s.on("listening", () => console.log("up"));\n` +
      `// Work still pending at SIGTERM time must not keep the process alive.\n` +
      `setInterval(() => {}, 1000);\n`
  );
  const child = spawn(process.execPath, ["--import", "tsx", script], {
    cwd: path.resolve(__dirname, ".."),
    stdio: ["ignore", "pipe", "pipe"],
  });
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("child did not start")), 20_000);
    child.stdout!.on("data", (d) => {
      if (String(d).includes("up")) {
        clearTimeout(t);
        resolve();
      }
    });
    let err = "";
    child.stderr!.on("data", (d) => (err += String(d)));
    child.on("exit", (c) => reject(new Error(`child exited early (${c}): ${err.slice(0, 500)}`)));
  });
  child.removeAllListeners("exit");
  const t0 = Date.now();
  const exited = new Promise<number | null>((r) => child.on("exit", (code) => r(code)));
  child.kill("SIGTERM");
  const code = await Promise.race([exited, new Promise<"timeout">((r) => setTimeout(() => r("timeout"), 5000))]);
  if (code === "timeout") child.kill("SIGKILL");
  assert.equal(code, 0);
  assert.ok(Date.now() - t0 < 5000);
});
