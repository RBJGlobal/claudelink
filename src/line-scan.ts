// Time-limited line reading for session transcripts.
//
// Why this exists: on 2026-12-05 one transcript read inside the Command Center
// never settled. Every later read of the same file queued behind it, the
// context watcher logged "previous tick still in flight" for about 12 hours,
// and /api/state never answered. The cause of the stuck read is not known.
// Every transcript read now goes through scanLines, which always settles: it
// returns when the stream ends, rejects on a stream error, and throws
// TimeLimitError after limitMs. After a time limit it stops calling onLine
// (lines already buffered are dropped), closes the reader and destroys the
// stream, so a stuck read can neither hold the caller nor change its state
// later.

import fs from "fs";
import path from "path";
import readline from "readline";
import { Readable } from "stream";

export class TimeLimitError extends Error {
  readonly code = "ETIMELIMIT";
  constructor(message: string) {
    super(message);
    this.name = "TimeLimitError";
  }
}

export interface ScanLinesOptions {
  /** First byte to read (inclusive). Default 0. */
  start?: number;
  /** Last byte to read (inclusive). Default end of file. */
  end?: number;
  /** Give up after this many milliseconds. */
  limitMs: number;
  /** Short name for the log and error text, e.g. "econ" or "arm-gate". */
  label: string;
  /** Test seam: supply the stream instead of opening `file`. */
  openStream?: () => Readable;
}

export interface ScanStats {
  lines: number;
  bytesRead: number;
  elapsedMs: number;
}

export async function scanLines(
  file: string,
  onLine: (line: string) => void,
  opts: ScanLinesOptions
): Promise<ScanStats> {
  const t0 = Date.now();
  const input: Readable = opts.openStream
    ? opts.openStream()
    : fs.createReadStream(file, { start: opts.start, end: opts.end, encoding: "utf-8" });
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  const bytesRead = (): number => {
    const b = (input as any).bytesRead;
    return typeof b === "number" ? b : -1;
  };
  let stopped = false;
  let lines = 0;
  let timer: NodeJS.Timeout | undefined;
  const work = (async () => {
    for await (const line of rl) {
      if (stopped) break;
      lines++;
      onLine(line);
    }
  })();
  const deadline = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), opts.limitMs);
  });
  try {
    const outcome = await Promise.race([work.then(() => "done" as const), deadline]);
    if (outcome === "timeout") {
      throw new TimeLimitError(
        `${opts.label}: read of ${path.basename(file)} passed ${opts.limitMs} ms ` +
          `(start=${opts.start ?? 0} end=${opts.end ?? "eof"} bytesRead=${bytesRead()} ` +
          `lines=${lines} elapsedMs=${Date.now() - t0})`
      );
    }
  } finally {
    stopped = true;
    if (timer) clearTimeout(timer);
    rl.close();
    // After rl.close() nothing listens for 'error' on the input; an error
    // reported while the stream is torn down would otherwise be uncaught and
    // end the Command Center.
    input.on("error", () => {});
    input.destroy();
  }
  return { lines, bytesRead: bytesRead(), elapsedMs: Date.now() - t0 };
}

/**
 * Settle `p` within `ms`: its own result, or TimeLimitError. The work behind
 * `p` is not cancelled; callers use this as an outer bound around calls whose
 * inner reads already clean up after themselves (scanLines).
 */
export function withTimeLimit<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TimeLimitError(`${label}: passed ${ms} ms`)), ms);
  });
  return Promise.race([p, deadline]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}
