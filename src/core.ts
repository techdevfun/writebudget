/**
 * writebudget core: measure what a coding agent writes to disk, detect
 * truncate-rewrite amplification in log directories, and gate both
 * against a user-set write budget.
 *
 * Honesty rules baked into this module:
 * - Process numbers come from Linux /proc/<pid>/io write_bytes: bytes
 *   the process caused to be sent to the storage layer. That is not
 *   NAND writes; page cache, compression, copy-on-write and cancelled
 *   writes sit between the two. SSD wear is an inference, never a
 *   measurement this tool makes.
 * - Directory numbers are a lower-bound estimate from polling file
 *   size/mtime/inode. A truncation dip missed between polls undercounts.
 * - Scan numbers are a hypothetical ("if rewritten once per second"),
 *   never a claim that a file is being rewritten.
 * - Anything that cannot be measured is UNKNOWN or REVIEW, never PASS.
 */
import { readdirSync, readFileSync, lstatSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

export const VERSION = "0.1.0";
export const MB = 1024 * 1024;
export const GB = 1024 * MB;

export type Verdict = "PASS" | "OVER" | "REVIEW" | "UNKNOWN";

export function exitCodeFor(verdict: Verdict): number {
  if (verdict === "PASS") return 0;
  if (verdict === "OVER" || verdict === "REVIEW") return 1;
  return 2; // UNKNOWN: could not measure
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes)) return "unknown";
  const sign = bytes < 0 ? "-" : "";
  const abs = Math.abs(bytes);
  if (abs < 1024) return `${sign}${Math.round(abs)} B`;
  const units = ["KB", "MB", "GB", "TB", "PB"];
  let value = abs;
  let unit = "B";
  for (const u of units) {
    if (value < 1024) break;
    value /= 1024;
    unit = u;
  }
  const digits = value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${sign}${value.toFixed(digits)} ${unit}`;
}

/** Amplification ratio: bytes written per net byte of growth. */
export function amplification(
  estimatedWrittenBytes: number,
  netGrowthBytes: number,
): number {
  return estimatedWrittenBytes / Math.max(netGrowthBytes, 1);
}

/** Hypothetical cost if a file of this size were rewritten once/second. */
export function hypotheticalRewriteGbPerHour(sizeBytes: number): number {
  return (sizeBytes * 3600) / GB;
}

export interface ProcIo {
  writeBytes: number;
  cancelledWriteBytes: number;
  wchar: number;
  readBytes: number;
}

export function parseProcIo(text: string): ProcIo | null {
  const fields = new Map<string, number>();
  for (const line of text.split("\n")) {
    const match = /^([a-z_]+):\s*(\d+)\s*$/.exec(line.trim());
    if (match && match[1] !== undefined && match[2] !== undefined) {
      fields.set(match[1], Number(match[2]));
    }
  }
  const writeBytes = fields.get("write_bytes");
  if (writeBytes === undefined) return null;
  return {
    writeBytes,
    cancelledWriteBytes: fields.get("cancelled_write_bytes") ?? 0,
    wchar: fields.get("wchar") ?? 0,
    readBytes: fields.get("read_bytes") ?? 0,
  };
}

export type ProcReadResult =
  | { ok: true; io: ProcIo }
  | {
      ok: false;
      reason: "not-found" | "permission" | "unparsable" | "error";
      detail: string;
    };

export function readProcIo(pid: number, procRoot = "/proc"): ProcReadResult {
  let text: string;
  try {
    text = readFileSync(join(procRoot, String(pid), "io"), "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? "error";
    if (code === "ENOENT" || code === "ESRCH") {
      return { ok: false, reason: "not-found", detail: `pid ${pid} not found` };
    }
    if (code === "EACCES" || code === "EPERM") {
      return {
        ok: false,
        reason: "permission",
        detail:
          `cannot read /proc/${pid}/io (permission denied). ` +
          "writebudget can measure your own processes without root; " +
          "other users' processes need root or CAP_SYS_PTRACE.",
      };
    }
    return {
      ok: false,
      reason: "error",
      detail: `cannot read /proc/${pid}/io: ${code}`,
    };
  }
  const io = parseProcIo(text);
  if (io === null) {
    return {
      ok: false,
      reason: "unparsable",
      detail: `/proc/${pid}/io had no write_bytes field`,
    };
  }
  return { ok: true, io };
}

/** Pids whose cmdline contains the pattern (own pid excluded). */
export function findPidsByMatch(pattern: string, procRoot = "/proc"): number[] {
  const pids: number[] = [];
  let entries: string[];
  try {
    entries = readdirSync(procRoot);
  } catch {
    return pids;
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (pid === process.pid) continue;
    try {
      const cmdline = readFileSync(join(procRoot, entry, "cmdline"), "utf8")
        .split("\0")
        .join(" ")
        .trim();
      if (cmdline.includes(pattern)) pids.push(pid);
    } catch {
      // Process vanished or unreadable cmdline: not a match we can prove.
    }
  }
  return pids.sort((a, b) => a - b);
}

export function readCmdline(pid: number, procRoot = "/proc"): string {
  try {
    return readFileSync(join(procRoot, String(pid), "cmdline"), "utf8")
      .split("\0")
      .join(" ")
      .trim();
  } catch {
    return "";
  }
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export interface ProcessWatchOptions {
  seconds: number;
  intervalMs: number;
  budgetMb?: number;
  platform?: string;
  procRoot?: string;
}

export interface ProcessResult {
  pid: number;
  cmdline: string;
  writtenBytes: number;
  cancelledWriteBytes: number;
  logicalWriteBytes: number;
  samples: number;
  exitedEarly: boolean;
  counterReset: boolean;
}

export interface ProcessWatchResult {
  verdict: Verdict;
  reason: string;
  windowSeconds: number;
  observedSeconds: number;
  totalWrittenBytes: number;
  totalLogicalWriteBytes: number;
  writeRateBytesPerSecond: number;
  projectedGbPerHour: number;
  budgetBytes: number | null;
  processes: ProcessResult[];
  complete: boolean;
  limits: string[];
}

const PROCESS_LIMITS = [
  "write_bytes counts bytes sent to the storage layer, not NAND writes; SSD wear is an inference.",
  "Buffered writes reach write_bytes only at writeback, and writes to tmpfs never do; a short window can undercount. Logical bytes (wchar) are reported alongside, and a budget verdict is REVIEW, not PASS, when logical writes exceed the budget but write_bytes does not.",
  "Only the watched pids are measured; child processes spawned later are not included unless matched.",
];

export async function watchProcesses(
  pids: number[],
  opts: ProcessWatchOptions,
): Promise<ProcessWatchResult> {
  const platform = opts.platform ?? process.platform;
  const budgetBytes = opts.budgetMb === undefined ? null : opts.budgetMb * MB;
  const base = {
    windowSeconds: opts.seconds,
    observedSeconds: 0,
    totalWrittenBytes: 0,
    totalLogicalWriteBytes: 0,
    writeRateBytesPerSecond: 0,
    projectedGbPerHour: 0,
    budgetBytes,
    processes: [] as ProcessResult[],
    complete: false,
    limits: PROCESS_LIMITS,
  };
  if (platform !== "linux") {
    return {
      ...base,
      verdict: "UNKNOWN",
      reason:
        `process write measurement needs Linux /proc/<pid>/io; this platform is ${platform}. ` +
        "Directory watch and scan still work here. No numbers were invented.",
    };
  }
  if (pids.length === 0) {
    return { ...base, verdict: "UNKNOWN", reason: "no pid to watch" };
  }

  interface Track {
    pid: number;
    cmdline: string;
    first: ProcIo;
    last: ProcIo;
    samples: number;
    exitedEarly: boolean;
    counterReset: boolean;
    alive: boolean;
  }
  const tracks = new Map<number, Track>();
  for (const pid of pids) {
    const first = readProcIo(pid, opts.procRoot);
    if (!first.ok) {
      return { ...base, verdict: "UNKNOWN", reason: first.detail };
    }
    tracks.set(pid, {
      pid,
      cmdline: readCmdline(pid, opts.procRoot),
      first: first.io,
      last: first.io,
      samples: 1,
      exitedEarly: false,
      counterReset: false,
      alive: true,
    });
  }

  const startedAt = Date.now();
  const deadline = startedAt + opts.seconds * 1000;
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(opts.intervalMs, remaining));
    for (const track of tracks.values()) {
      if (!track.alive) continue;
      const sample = readProcIo(track.pid, opts.procRoot);
      if (!sample.ok) {
        track.alive = false;
        track.exitedEarly = Date.now() < deadline - 1;
        continue;
      }
      if (sample.io.writeBytes < track.last.writeBytes) {
        track.counterReset = true;
      }
      track.last = sample.io;
      track.samples += 1;
    }
    if ([...tracks.values()].every((t) => !t.alive)) break;
  }
  const observedSeconds = Math.max((Date.now() - startedAt) / 1000, 0.001);

  const processes: ProcessResult[] = [...tracks.values()].map((t) => ({
    pid: t.pid,
    cmdline: t.cmdline,
    writtenBytes: Math.max(t.last.writeBytes - t.first.writeBytes, 0),
    cancelledWriteBytes: Math.max(
      t.last.cancelledWriteBytes - t.first.cancelledWriteBytes,
      0,
    ),
    logicalWriteBytes: Math.max(t.last.wchar - t.first.wchar, 0),
    samples: t.samples,
    exitedEarly: t.exitedEarly,
    counterReset: t.counterReset,
  }));
  const totalWrittenBytes = processes.reduce(
    (sum, p) => sum + p.writtenBytes,
    0,
  );
  const totalLogicalWriteBytes = processes.reduce(
    (sum, p) => sum + p.logicalWriteBytes,
    0,
  );
  const rate = totalWrittenBytes / observedSeconds;
  const complete = processes.every((p) => !p.exitedEarly && !p.counterReset);
  const result: ProcessWatchResult = {
    verdict: "PASS",
    reason: "",
    windowSeconds: opts.seconds,
    observedSeconds,
    totalWrittenBytes,
    totalLogicalWriteBytes,
    writeRateBytesPerSecond: rate,
    projectedGbPerHour: (rate * 3600) / GB,
    budgetBytes,
    processes,
    complete,
    limits: PROCESS_LIMITS,
  };
  if (processes.some((p) => p.counterReset)) {
    result.verdict = "UNKNOWN";
    result.reason =
      "a write_bytes counter went backwards (pid reuse or counter reset); the measurement cannot be trusted";
  } else if (budgetBytes !== null && totalWrittenBytes > budgetBytes) {
    result.verdict = "OVER";
    result.reason = `wrote ${formatBytes(totalWrittenBytes)} in ${observedSeconds.toFixed(1)}s, over the ${formatBytes(budgetBytes)} budget`;
  } else if (budgetBytes !== null && totalLogicalWriteBytes > budgetBytes) {
    result.verdict = "REVIEW";
    result.reason = `logical writes were ${formatBytes(totalLogicalWriteBytes)}, over the ${formatBytes(budgetBytes)} budget, but only ${formatBytes(totalWrittenBytes)} reached the storage layer in the window; the rest may be buffered, on tmpfs, or not disk writes at all, so this cannot be a clean PASS`;
  } else if (!complete) {
    result.verdict = "REVIEW";
    result.reason =
      "a watched process exited before the window ended; bytes flushed after the last sample may be missed, so this is not a clean PASS";
  } else if (budgetBytes !== null) {
    result.reason = `wrote ${formatBytes(totalWrittenBytes)} in ${observedSeconds.toFixed(1)}s, inside the ${formatBytes(budgetBytes)} budget`;
  } else {
    result.reason = `wrote ${formatBytes(totalWrittenBytes)} in ${observedSeconds.toFixed(1)}s (no budget set)`;
  }
  return result;
}

// ---------------------------------------------------------------------
// Directory watch: truncation / rewrite detection by polling stat.
// ---------------------------------------------------------------------

export interface FileState {
  size: number;
  mtimeMs: number;
  ino: number;
}

export interface Snapshot {
  files: Map<string, FileState>;
  unreadable: number;
  capped: boolean;
}

export const MAX_INVENTORY_FILES = 10000;

export function snapshotDir(
  dir: string,
  maxFiles = MAX_INVENTORY_FILES,
): Snapshot {
  const files = new Map<string, FileState>();
  let unreadable = 0;
  let capped = false;
  const stack: string[] = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) break;
    let entries: string[];
    try {
      entries = readdirSync(current);
    } catch {
      unreadable += 1;
      continue;
    }
    for (const entry of entries) {
      const full = join(current, entry);
      let st;
      try {
        st = lstatSync(full);
      } catch {
        unreadable += 1;
        continue;
      }
      if (st.isDirectory()) {
        stack.push(full);
      } else if (st.isFile()) {
        if (files.size >= maxFiles) {
          capped = true;
          continue;
        }
        files.set(full, { size: st.size, mtimeMs: st.mtimeMs, ino: st.ino });
      }
      // Symlinks and special files are not followed or counted.
    }
  }
  return { files, unreadable, capped };
}

export interface DiffResult {
  estimatedWrittenBytes: number;
  netGrowthBytes: number;
  truncations: number;
  replacements: number;
  sameSizeRewrites: number;
  created: number;
  deleted: number;
  hotFiles: Map<string, number>;
}

/**
 * Lower-bound estimate of bytes written between two snapshots.
 * - new file: its size was written.
 * - inode change at same path (atomic replace): its size was written.
 * - size drop, same inode (truncation): at least the current size was
 *   rewritten after the truncate; the regrowth is counted when seen.
 * - size growth, same inode: at least the growth was written (append
 *   assumption; a rewrite that also grows is only caught via its
 *   truncation dip, hence "lower bound").
 * - same size, mtime changed: counted only with assumeRewriteOnMtime,
 *   because a one-byte in-place edit looks identical in stat data.
 */
export function diffSnapshots(
  prev: Map<string, FileState>,
  curr: Map<string, FileState>,
  assumeRewriteOnMtime: boolean,
): DiffResult {
  const out: DiffResult = {
    estimatedWrittenBytes: 0,
    netGrowthBytes: 0,
    truncations: 0,
    replacements: 0,
    sameSizeRewrites: 0,
    created: 0,
    deleted: 0,
    hotFiles: new Map(),
  };
  const addWritten = (path: string, bytes: number): void => {
    if (bytes <= 0) return;
    out.estimatedWrittenBytes += bytes;
    out.hotFiles.set(path, (out.hotFiles.get(path) ?? 0) + bytes);
  };
  for (const [path, now] of curr) {
    const before = prev.get(path);
    if (before === undefined) {
      out.created += 1;
      out.netGrowthBytes += now.size;
      addWritten(path, now.size);
      continue;
    }
    out.netGrowthBytes += now.size - before.size;
    if (now.ino !== before.ino) {
      out.replacements += 1;
      addWritten(path, now.size);
    } else if (now.size < before.size) {
      out.truncations += 1;
      addWritten(path, now.size);
    } else if (now.size > before.size) {
      addWritten(path, now.size - before.size);
    } else if (now.mtimeMs !== before.mtimeMs) {
      out.sameSizeRewrites += 1;
      if (assumeRewriteOnMtime) addWritten(path, now.size);
    }
  }
  for (const [path, before] of prev) {
    if (!curr.has(path)) {
      out.deleted += 1;
      out.netGrowthBytes -= before.size;
    }
  }
  return out;
}

export interface DirWatchOptions {
  seconds: number;
  intervalMs: number;
  budgetMb?: number;
  assumeRewriteOnMtime?: boolean;
}

export interface DirWatchResult {
  verdict: Verdict;
  reason: string;
  dir: string;
  windowSeconds: number;
  polls: number;
  filesTracked: number;
  estimatedWrittenBytes: number;
  netGrowthBytes: number;
  amplification: number;
  truncations: number;
  replacements: number;
  sameSizeRewrites: number;
  budgetBytes: number | null;
  hotFiles: { path: string; estimatedWrittenBytes: number }[];
  complete: boolean;
  limits: string[];
}

const DIR_LIMITS = [
  "Directory estimate is a lower bound from polling size/mtime/inode; a truncation dip missed between polls undercounts. Use a small --interval-ms, and process watch for exact bytes.",
  "Same-size rewrites are only counted with --assume-rewrite-on-mtime, because in-place edits look identical in stat data.",
];

export async function watchDir(
  dir: string,
  opts: DirWatchOptions,
): Promise<DirWatchResult> {
  const budgetBytes = opts.budgetMb === undefined ? null : opts.budgetMb * MB;
  const base: DirWatchResult = {
    verdict: "UNKNOWN",
    reason: "",
    dir,
    windowSeconds: opts.seconds,
    polls: 0,
    filesTracked: 0,
    estimatedWrittenBytes: 0,
    netGrowthBytes: 0,
    amplification: 0,
    truncations: 0,
    replacements: 0,
    sameSizeRewrites: 0,
    budgetBytes,
    hotFiles: [],
    complete: false,
    limits: DIR_LIMITS,
  };
  if (!existsSync(dir)) {
    return { ...base, reason: `directory not found: ${dir}` };
  }
  let prev = snapshotDir(dir);
  let unreadable = prev.unreadable;
  let capped = prev.capped;
  const totals: DiffResult = {
    estimatedWrittenBytes: 0,
    netGrowthBytes: 0,
    truncations: 0,
    replacements: 0,
    sameSizeRewrites: 0,
    created: 0,
    deleted: 0,
    hotFiles: new Map(),
  };
  const deadline = Date.now() + opts.seconds * 1000;
  let polls = 1;
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(opts.intervalMs, remaining));
    const curr = snapshotDir(dir);
    polls += 1;
    unreadable += curr.unreadable;
    capped = capped || curr.capped;
    const diff = diffSnapshots(
      prev.files,
      curr.files,
      opts.assumeRewriteOnMtime ?? false,
    );
    totals.estimatedWrittenBytes += diff.estimatedWrittenBytes;
    totals.netGrowthBytes += diff.netGrowthBytes;
    totals.truncations += diff.truncations;
    totals.replacements += diff.replacements;
    totals.sameSizeRewrites += diff.sameSizeRewrites;
    for (const [path, bytes] of diff.hotFiles) {
      totals.hotFiles.set(path, (totals.hotFiles.get(path) ?? 0) + bytes);
    }
    prev = curr;
  }
  const amp = amplification(
    totals.estimatedWrittenBytes,
    totals.netGrowthBytes,
  );
  const complete = !capped && unreadable === 0;
  const rewriteEvents =
    totals.truncations + totals.replacements + totals.sameSizeRewrites;
  const result: DirWatchResult = {
    ...base,
    polls,
    filesTracked: prev.files.size,
    estimatedWrittenBytes: totals.estimatedWrittenBytes,
    netGrowthBytes: totals.netGrowthBytes,
    amplification: amp,
    truncations: totals.truncations,
    replacements: totals.replacements,
    sameSizeRewrites: totals.sameSizeRewrites,
    hotFiles: [...totals.hotFiles.entries()]
      .map(([path, bytes]) => ({ path, estimatedWrittenBytes: bytes }))
      .sort((a, b) => b.estimatedWrittenBytes - a.estimatedWrittenBytes)
      .slice(0, 10),
    complete,
  };
  if (budgetBytes !== null && totals.estimatedWrittenBytes > budgetBytes) {
    result.verdict = "OVER";
    result.reason = `estimated at least ${formatBytes(totals.estimatedWrittenBytes)} written in ${opts.seconds}s, over the ${formatBytes(budgetBytes)} budget (amplification ${amp.toFixed(1)}x)`;
  } else if (!complete) {
    result.verdict = "REVIEW";
    result.reason = capped
      ? `inventory capped at ${MAX_INVENTORY_FILES} files; the estimate covers only part of the directory`
      : "some entries could not be read; the estimate may miss writes";
  } else if (budgetBytes === null && rewriteEvents > 0) {
    result.verdict = "REVIEW";
    result.reason = `${rewriteEvents} rewrite event(s) detected (truncations ${totals.truncations}, replacements ${totals.replacements}, same-size rewrites ${totals.sameSizeRewrites}); estimated at least ${formatBytes(totals.estimatedWrittenBytes)} written for ${formatBytes(totals.netGrowthBytes)} net growth (amplification ${amp.toFixed(1)}x)`;
  } else {
    result.verdict = "PASS";
    result.reason =
      budgetBytes !== null
        ? `estimated at least ${formatBytes(totals.estimatedWrittenBytes)} written in ${opts.seconds}s, inside the ${formatBytes(budgetBytes)} budget (amplification ${amp.toFixed(1)}x)`
        : `no rewrite events; estimated ${formatBytes(totals.estimatedWrittenBytes)} written for ${formatBytes(totals.netGrowthBytes)} net growth (amplification ${amp.toFixed(1)}x)`;
  }
  return result;
}

// ---------------------------------------------------------------------
// Scan: rewrite-risk inventory of agent log folders.
// ---------------------------------------------------------------------

export const DEFAULT_SCAN_DIRS = [".gemini", ".claude", ".codex", ".cursor"];
const LOG_LIKE = /(\.log|\.jsonl|\.ndjson|-wal|\.wal|\.txt)$/i;
export const MAX_SCAN_FILES = 200000;

export interface ScanFile {
  path: string;
  sizeBytes: number;
  logLike: boolean;
  hypotheticalGbPerHour: number;
  overThreshold: boolean;
}

export interface ScanResult {
  verdict: Verdict;
  reason: string;
  dirsScanned: string[];
  dirsSkipped: string[];
  filesSeen: number;
  thresholdBytes: number;
  files: ScanFile[];
  complete: boolean;
  limits: string[];
}

const SCAN_LIMITS = [
  "Scan is a risk inventory: GB/hour is hypothetical (if the file were rewritten once per second). It does not prove any file is being rewritten. Use watch to measure.",
  "Symlinks are not followed.",
];

export function scanDirs(
  dirs: string[],
  opts: { thresholdMb: number; top: number; explicit: boolean },
): ScanResult {
  const thresholdBytes = opts.thresholdMb * MB;
  const dirsScanned: string[] = [];
  const dirsSkipped: string[] = [];
  const found: ScanFile[] = [];
  let filesSeen = 0;
  let capped = false;
  let unreadable = 0;

  for (const dir of dirs) {
    if (!existsSync(dir)) {
      if (opts.explicit) {
        return {
          verdict: "UNKNOWN",
          reason: `directory not found: ${dir}`,
          dirsScanned,
          dirsSkipped,
          filesSeen,
          thresholdBytes,
          files: [],
          complete: false,
          limits: SCAN_LIMITS,
        };
      }
      dirsSkipped.push(dir);
      continue;
    }
    dirsScanned.push(dir);
    const stack: string[] = [dir];
    while (stack.length > 0) {
      const current = stack.pop();
      if (current === undefined) break;
      let entries: string[];
      try {
        entries = readdirSync(current);
      } catch {
        unreadable += 1;
        continue;
      }
      for (const entry of entries) {
        const full = join(current, entry);
        let st;
        try {
          st = lstatSync(full);
        } catch {
          unreadable += 1;
          continue;
        }
        if (st.isDirectory()) {
          stack.push(full);
        } else if (st.isFile()) {
          filesSeen += 1;
          if (filesSeen > MAX_SCAN_FILES) {
            capped = true;
            continue;
          }
          const logLike = LOG_LIKE.test(entry);
          if (
            st.size >= Math.min(thresholdBytes, MB) ||
            (logLike && st.size >= thresholdBytes)
          ) {
            found.push({
              path: full,
              sizeBytes: st.size,
              logLike,
              hypotheticalGbPerHour: hypotheticalRewriteGbPerHour(st.size),
              overThreshold: logLike && st.size > thresholdBytes,
            });
          }
        }
      }
    }
  }

  found.sort((a, b) => b.sizeBytes - a.sizeBytes);
  const over = found.filter((f) => f.overThreshold);
  const complete = !capped && unreadable === 0;
  let verdict: Verdict = "PASS";
  let reason = `no log-like file over ${formatBytes(thresholdBytes)} in ${dirsScanned.length} director${dirsScanned.length === 1 ? "y" : "ies"}`;
  if (dirsScanned.length === 0) {
    verdict = "UNKNOWN";
    reason = "none of the default agent log directories exist on this machine";
  } else if (over.length > 0) {
    const worst = over[0];
    verdict = "REVIEW";
    reason =
      `${over.length} log-like file(s) over ${formatBytes(thresholdBytes)}; ` +
      (worst
        ? `largest is ${formatBytes(worst.sizeBytes)}, which would cost about ${worst.hypotheticalGbPerHour.toFixed(1)} GB/hour if rewritten once per second (hypothetical)`
        : "");
  } else if (!complete) {
    verdict = "REVIEW";
    reason = capped
      ? `scan capped at ${MAX_SCAN_FILES} files; results are partial`
      : "some entries could not be read; results may be partial";
  }
  return {
    verdict,
    reason,
    dirsScanned,
    dirsSkipped,
    filesSeen,
    thresholdBytes,
    files: found.slice(0, opts.top),
    complete,
    limits: SCAN_LIMITS,
  };
}

export function defaultScanDirs(): string[] {
  return DEFAULT_SCAN_DIRS.map((d) => join(homedir(), d));
}
