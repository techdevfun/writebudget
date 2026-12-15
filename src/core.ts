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
import {
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  lstatSync,
  statSync,
  existsSync,
} from "node:fs";
import { basename, join } from "node:path";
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

export type ProcReadErrorReason = "not-found" | "permission" | "error";

/** Map a filesystem error code from reading /proc/<pid>/io to a reason. */
export function procReadErrorReason(code: string): ProcReadErrorReason {
  if (code === "ENOENT" || code === "ESRCH") return "not-found";
  if (code === "EACCES" || code === "EPERM") return "permission";
  return "error";
}

export function readProcIo(pid: number, procRoot = "/proc"): ProcReadResult {
  let text: string;
  try {
    text = readFileSync(join(procRoot, String(pid), "io"), "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? "error";
    const reason = procReadErrorReason(code);
    if (reason === "not-found") {
      return { ok: false, reason: "not-found", detail: `pid ${pid} not found` };
    }
    if (reason === "permission") {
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
  "Buffered writes reach write_bytes only at writeback, and writes to tmpfs never do; a short window can undercount. Logical bytes (wchar) are reported alongside. The verdict is REVIEW, not PASS, when logical writes exceed the budget but write_bytes does not, and also with no budget when logical writes materially exceed write_bytes (over 1 MB more and more than double), because a clean PASS would hide writes this tool cannot place.",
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
  } else if (
    budgetBytes === null &&
    totalLogicalWriteBytes - totalWrittenBytes > MB &&
    totalLogicalWriteBytes > 2 * totalWrittenBytes
  ) {
    result.verdict = "REVIEW";
    result.reason = `logical writes were ${formatBytes(totalLogicalWriteBytes)} but only ${formatBytes(totalWrittenBytes)} reached the storage layer in ${observedSeconds.toFixed(1)}s; the rest may be buffered, on tmpfs, or not disk writes at all, so this is not a clean PASS (set --budget-mb or watch longer to judge it)`;
  } else if (budgetBytes !== null) {
    result.reason = `wrote ${formatBytes(totalWrittenBytes)} to the storage layer in ${observedSeconds.toFixed(1)}s, inside the ${formatBytes(budgetBytes)} budget (logical writes ${formatBytes(totalLogicalWriteBytes)})`;
  } else {
    result.reason = `wrote ${formatBytes(totalWrittenBytes)} to the storage layer in ${observedSeconds.toFixed(1)}s (logical writes ${formatBytes(totalLogicalWriteBytes)}; no budget set)`;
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
  dev?: number;
}

export interface Snapshot {
  files: Map<string, FileState>;
  unreadable: number;
  capped: boolean;
  /** File symlinks whose target was counted. */
  symlinksFollowed: number;
  /** Directory or broken symlinks that were not followed. */
  symlinksSkipped: number;
}

export const MAX_INVENTORY_FILES = 10000;

export function snapshotDir(
  dir: string,
  maxFiles = MAX_INVENTORY_FILES,
): Snapshot {
  const files = new Map<string, FileState>();
  const seenInodes = new Set<string>();
  let unreadable = 0;
  let capped = false;
  let symlinksFollowed = 0;
  let symlinksSkipped = 0;
  const addFile = (
    full: string,
    st: { size: number; mtimeMs: number; ino: number; dev: number },
  ): void => {
    // The same inode reached through two paths (a file plus a symlink
    // to it, or two symlinks) is one file; count it once.
    const key = `${st.dev}:${st.ino}`;
    if (seenInodes.has(key)) return;
    if (files.size >= maxFiles) {
      capped = true;
      return;
    }
    seenInodes.add(key);
    files.set(full, {
      size: st.size,
      mtimeMs: st.mtimeMs,
      ino: st.ino,
      dev: st.dev,
    });
  };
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
      if (st.isSymbolicLink()) {
        // Follow file symlinks and count the target: agent log trees
        // are commonly symlinked, and skipping them silently would
        // PASS a directory whose real log lives elsewhere. Directory
        // symlinks are not followed (cycle risk) and broken links
        // cannot be counted; both are reported and degrade the
        // verdict to REVIEW instead of passing silently.
        let target;
        try {
          target = statSync(full);
        } catch {
          symlinksSkipped += 1;
          continue;
        }
        if (target.isFile()) {
          symlinksFollowed += 1;
          addFile(full, target);
        } else {
          symlinksSkipped += 1;
        }
      } else if (st.isDirectory()) {
        stack.push(full);
      } else if (st.isFile()) {
        addFile(full, st);
      }
      // Special files (sockets, fifos, devices) carry no log bytes.
    }
  }
  return { files, unreadable, capped, symlinksFollowed, symlinksSkipped };
}

export interface DiffResult {
  estimatedWrittenBytes: number;
  netGrowthBytes: number;
  truncations: number;
  replacements: number;
  sameSizeRewrites: number;
  /** Sum of file sizes at same-size rewrite events (exposure, not a
   * byte count: a one-byte edit and a full rewrite look the same). */
  sameSizeRewriteFileBytes: number;
  /** Growth events on a file that already had bytes. Stat data cannot
   * distinguish an append from a truncate-rewrite that also grew (the
   * issue #1641 shape: the log grows by a few bytes while being
   * rewritten in full), so each such event is ambiguous. */
  ambiguousGrowthEvents: number;
  /** Net growth across ambiguous growth events (what was counted). */
  ambiguousGrowthBytes: number;
  /** Sum of the file size at each ambiguous growth event: the bytes
   * written for those events if every growth was exactly one full
   * rewrite per observed poll transition. Not a byte count, and not
   * a bound on faster rewrites: several rewrites between two polls
   * collapse into the one observed transition. */
  ambiguousGrowthExposureBytes: number;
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
 * - size growth, same inode, file already had bytes: at least the
 *   growth was written (append assumption for the counted estimate),
 *   but the event is ambiguous: a fast truncate-rewrite that grows by
 *   a few bytes leaves exactly this stat trace, and no same-size event
 *   fires. The file size at the event is tracked as exposure (the
 *   bytes if the growth was one full rewrite per observed poll transition). With
 *   assumeRewriteOnMtime the full file size is counted instead of
 *   only the growth. Growth from empty is not ambiguous: the counted
 *   growth is the whole file either way.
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
    sameSizeRewriteFileBytes: 0,
    ambiguousGrowthEvents: 0,
    ambiguousGrowthBytes: 0,
    ambiguousGrowthExposureBytes: 0,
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
      const growth = now.size - before.size;
      if (before.size > 0) {
        // Ambiguous growth: append and rewrite-plus-growth are the
        // same stat trace. Count the growth by default, the full
        // file size when the user opts into the rewrite assumption,
        // and always track the exposure so the verdict can refuse a
        // clean PASS it cannot prove.
        out.ambiguousGrowthEvents += 1;
        out.ambiguousGrowthBytes += growth;
        out.ambiguousGrowthExposureBytes += now.size;
        addWritten(path, assumeRewriteOnMtime ? now.size : growth);
      } else {
        addWritten(path, growth);
      }
    } else if (now.mtimeMs !== before.mtimeMs) {
      out.sameSizeRewrites += 1;
      out.sameSizeRewriteFileBytes += now.size;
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
  maxInventoryFiles?: number;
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
  /** Same-size rewrites whose bytes were not counted (no opt-in). */
  uncountedSameSizeRewrites: number;
  /** Sum of file sizes at those events: exposure, not a byte count. */
  uncountedSameSizeFileBytes: number;
  /** Growth events on files that already had bytes (append vs
   * rewrite-plus-growth cannot be distinguished by stat). */
  ambiguousGrowthEvents: number;
  /** Net growth across those events (what the estimate counted). */
  ambiguousGrowthBytes: number;
  /** Sum of file sizes at those events: writes if every growth was
   * exactly one full rewrite per observed poll transition (faster
   * rewrites collapse between polls; see limits). Counted at full
   * size only with --assume-rewrite-on-mtime; otherwise it gates
   * the verdict together with counted writes. */
  ambiguousGrowthExposureBytes: number;
  /** Counted writes outside ambiguous growth plus exposure:
   * estimatedWrittenBytes - ambiguousGrowthBytes +
   * ambiguousGrowthExposureBytes. This combined figure, not
   * exposure alone, is compared to the budget (or the 10 MB
   * no-budget threshold): counted writes elsewhere in the window
   * do not disappear because an ambiguous event also happened.
   * With --assume-rewrite-on-mtime the estimate already counts
   * exposure at full size, so this equals estimatedWrittenBytes. */
  combinedCountedPlusExposureBytes: number;
  symlinksFollowed: number;
  symlinksSkipped: number;
  budgetBytes: number | null;
  hotFiles: { path: string; estimatedWrittenBytes: number }[];
  complete: boolean;
  limits: string[];
}

/**
 * No-budget materiality threshold for ambiguous growth: with no budget
 * to compare against, cumulative exposure over this many bytes is
 * REVIEW (the same 10 MB scale as the default scan threshold). Under
 * it, the exposure is still reported and named in a qualified PASS.
 * With a budget, the budget itself is the threshold.
 */
export const AMBIGUOUS_GROWTH_NO_BUDGET_BYTES = 10 * MB;

const DIR_LIMITS = [
  "Directory estimate is a lower bound from polling size/mtime/inode. A fast truncate-rewrite can finish between polls (even at 50 ms) and leave only an mtime change; the dip itself is not guaranteed to be seen. Use a small --interval-ms, and process watch for exact bytes.",
  "Same-size rewrites are only counted as bytes with --assume-rewrite-on-mtime, because in-place edits look identical in stat data. Without that flag, any same-size rewrite makes the verdict REVIEW, never PASS, budget or not: the tool detected a rewrite it did not count.",
  "Growth of a file that already has bytes is ambiguous: stat cannot distinguish an append from a truncate-rewrite that also grew (the #1641 shape). Only the growth is counted, but file size per event is tracked as exposure; counted writes outside that growth plus exposure over the budget (or 10 MB with no budget) is REVIEW, never a clean PASS, so legit appends to large logs under small budgets also REVIEW. --assume-rewrite-on-mtime counts full file size instead and overcounts legit appends; it also overcounts a single rewrite caught mid-flight (a 2 MB log seen truncated to 1 MB, then regrown to 2 MB, counts 1 MB plus 2 MB = 3 MB for one 2 MB rewrite).",
  "Exposure assumes at most one full rewrite per observed poll transition; it does not bound faster rewrites. Rewrites faster than the poll rate collapse into one observed event (in testing, a 120 KB log rewritten about 500 times per second, about 75 MB written, collapsed to 23 observed events and about 2.7 MB exposure at the default 50 ms poll and PASSed a 5 MB budget). A file created and deleted entirely between polls, or rewritten at the same size with its mtime preserved, can likewise leave no stat trace. Process watch is the exact-bytes path.",
  "File symlinks are followed and their targets counted. Directory symlinks are not followed and broken links cannot be counted; either one makes the verdict REVIEW, never a silent PASS.",
];

/**
 * Combined counted-plus-exposure figure for ambiguous growth.
 * estimatedWrittenBytes already includes the counted net growth of
 * ambiguous events, so that growth is subtracted before adding
 * exposure, to avoid counting it twice. Comparing exposure alone
 * to the limit would PASS a window where counted writes elsewhere
 * plus exposure jointly exceed it.
 */
export function combinedCountedPlusExposure(
  estimatedWrittenBytes: number,
  ambiguousGrowthBytes: number,
  ambiguousGrowthExposureBytes: number,
): number {
  return (
    estimatedWrittenBytes - ambiguousGrowthBytes + ambiguousGrowthExposureBytes
  );
}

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
    uncountedSameSizeRewrites: 0,
    uncountedSameSizeFileBytes: 0,
    ambiguousGrowthEvents: 0,
    ambiguousGrowthBytes: 0,
    ambiguousGrowthExposureBytes: 0,
    combinedCountedPlusExposureBytes: 0,
    symlinksFollowed: 0,
    symlinksSkipped: 0,
    budgetBytes,
    hotFiles: [],
    complete: false,
    limits: DIR_LIMITS,
  };
  if (!existsSync(dir)) {
    return { ...base, reason: `directory not found: ${dir}` };
  }
  const maxFiles = opts.maxInventoryFiles ?? MAX_INVENTORY_FILES;
  let prev = snapshotDir(dir, maxFiles);
  let unreadable = prev.unreadable;
  let capped = prev.capped;
  let symlinksFollowed = prev.symlinksFollowed;
  let symlinksSkipped = prev.symlinksSkipped;
  const totals: DiffResult = {
    estimatedWrittenBytes: 0,
    netGrowthBytes: 0,
    truncations: 0,
    replacements: 0,
    sameSizeRewrites: 0,
    sameSizeRewriteFileBytes: 0,
    ambiguousGrowthEvents: 0,
    ambiguousGrowthBytes: 0,
    ambiguousGrowthExposureBytes: 0,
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
    const curr = snapshotDir(dir, maxFiles);
    polls += 1;
    unreadable += curr.unreadable;
    capped = capped || curr.capped;
    symlinksFollowed = Math.max(symlinksFollowed, curr.symlinksFollowed);
    symlinksSkipped = Math.max(symlinksSkipped, curr.symlinksSkipped);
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
    totals.sameSizeRewriteFileBytes += diff.sameSizeRewriteFileBytes;
    totals.ambiguousGrowthEvents += diff.ambiguousGrowthEvents;
    totals.ambiguousGrowthBytes += diff.ambiguousGrowthBytes;
    totals.ambiguousGrowthExposureBytes += diff.ambiguousGrowthExposureBytes;
    for (const [path, bytes] of diff.hotFiles) {
      totals.hotFiles.set(path, (totals.hotFiles.get(path) ?? 0) + bytes);
    }
    prev = curr;
  }
  const amp = amplification(
    totals.estimatedWrittenBytes,
    totals.netGrowthBytes,
  );
  const complete = !capped && unreadable === 0 && symlinksSkipped === 0;
  const assume = opts.assumeRewriteOnMtime ?? false;
  const uncountedSameSizeRewrites = assume ? 0 : totals.sameSizeRewrites;
  const uncountedSameSizeFileBytes = assume
    ? 0
    : totals.sameSizeRewriteFileBytes;
  const ambiguousEvents = totals.ambiguousGrowthEvents;
  const ambiguousExposure = totals.ambiguousGrowthExposureBytes;
  // With the opt-in flag, ambiguous growth is already counted at full
  // file size, so nothing about it is uncounted. Without it, counted
  // writes outside the ambiguous growth plus exposure over the
  // budget (or over the no-budget materiality threshold) means a
  // clean PASS would claim the budget was respected when stat data
  // cannot prove it: the growing truncate-rewrite hides exactly
  // here, one branch over from the same-size case, and counted
  // writes elsewhere in the window count against the same budget.
  const countedOutsideAmbiguous =
    totals.estimatedWrittenBytes - totals.ambiguousGrowthBytes;
  const combined = assume
    ? totals.estimatedWrittenBytes
    : combinedCountedPlusExposure(
        totals.estimatedWrittenBytes,
        totals.ambiguousGrowthBytes,
        ambiguousExposure,
      );
  const ambiguousLimit = budgetBytes ?? AMBIGUOUS_GROWTH_NO_BUDGET_BYTES;
  const ambiguousOver =
    !assume && ambiguousEvents > 0 && combined > ambiguousLimit;
  const rewriteEvents =
    totals.truncations +
    totals.replacements +
    totals.sameSizeRewrites +
    (assume ? ambiguousEvents : 0);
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
    uncountedSameSizeRewrites,
    uncountedSameSizeFileBytes,
    ambiguousGrowthEvents: ambiguousEvents,
    ambiguousGrowthBytes: totals.ambiguousGrowthBytes,
    ambiguousGrowthExposureBytes: ambiguousExposure,
    combinedCountedPlusExposureBytes: combined,
    symlinksFollowed,
    symlinksSkipped,
    hotFiles: [...totals.hotFiles.entries()]
      .map(([path, bytes]) => ({ path, estimatedWrittenBytes: bytes }))
      .sort((a, b) => b.estimatedWrittenBytes - a.estimatedWrittenBytes)
      .slice(0, 10),
    complete,
  };
  if (budgetBytes !== null && totals.estimatedWrittenBytes > budgetBytes) {
    result.verdict = "OVER";
    result.reason =
      `estimated at least ${formatBytes(totals.estimatedWrittenBytes)} written in ${opts.seconds}s, over the ${formatBytes(budgetBytes)} budget (amplification ${amp.toFixed(1)}x)` +
      (!assume && ambiguousEvents > 0
        ? `; plus ambiguous growth exposure ${formatBytes(ambiguousExposure)} if each growth was one full rewrite per observed poll transition (combined counted plus exposure ${formatBytes(combined)})`
        : "");
  } else if (!complete) {
    result.verdict = "REVIEW";
    result.reason = capped
      ? `inventory capped at ${maxFiles} files; the estimate covers only part of the directory`
      : symlinksSkipped > 0
        ? `${symlinksSkipped} symlink(s) were not followed (directory or broken links); writes behind them are not counted, so this is not a clean PASS`
        : "some entries could not be read; the estimate may miss writes";
  } else if (uncountedSameSizeRewrites > 0 || ambiguousOver) {
    // Rewrites the estimate did not count must never PASS, with or
    // without a budget: a fast truncate-rewrite that finishes between
    // polls leaves either a same-size mtime change or a small growth
    // on a large file, and both are the failure this tool exists to
    // catch. The growth case cannot be told apart from a legit
    // append by stat data, which is exactly why the verdict is
    // REVIEW once the exposure can exceed the budget.
    result.verdict = "REVIEW";
    const clauses: string[] = [];
    if (uncountedSameSizeRewrites > 0) {
      clauses.push(
        `${uncountedSameSizeRewrites} same-size rewrite(s) detected but not counted ` +
          `(files totalling ${formatBytes(uncountedSameSizeFileBytes)} at those events; ` +
          "each could be anything from a one-byte edit to a full rewrite, so no byte " +
          "count is claimed)",
      );
    }
    if (ambiguousOver) {
      clauses.push(
        `${ambiguousEvents} ambiguous growth event(s): existing files grew by ` +
          `${formatBytes(totals.ambiguousGrowthBytes)} in total, but stat data cannot ` +
          "distinguish an append from a truncate-rewrite that also grew; counted " +
          `writes outside that growth were ${formatBytes(countedOutsideAmbiguous)} and ` +
          `exposure is ${formatBytes(ambiguousExposure)} if each growth was one full ` +
          `rewrite per observed poll transition, a combined ${formatBytes(combined)}, ` +
          (budgetBytes !== null
            ? `over the ${formatBytes(budgetBytes)} budget`
            : `over the ${formatBytes(AMBIGUOUS_GROWTH_NO_BUDGET_BYTES)} no-budget materiality threshold`),
      );
    }
    result.reason =
      clauses.join("; ") +
      `. Estimated at least ${formatBytes(totals.estimatedWrittenBytes)} written` +
      (budgetBytes !== null && !ambiguousOver
        ? ` against the ${formatBytes(budgetBytes)} budget`
        : "") +
      ". Re-run with --assume-rewrite-on-mtime to count each such event at " +
      "full file size, or use process watch for exact bytes";
  } else if (budgetBytes === null && rewriteEvents > 0) {
    result.verdict = "REVIEW";
    result.reason = `${rewriteEvents} rewrite event(s) detected (truncations ${totals.truncations}, replacements ${totals.replacements}, same-size rewrites ${totals.sameSizeRewrites}${assume ? `, ambiguous growth counted at full size ${ambiguousEvents}` : ""}); estimated at least ${formatBytes(totals.estimatedWrittenBytes)} written for ${formatBytes(totals.netGrowthBytes)} net growth (amplification ${amp.toFixed(1)}x)`;
  } else {
    result.verdict = "PASS";
    // A PASS with material ambiguous exposure is qualified, not
    // clean: name the combined counted-plus-exposure figure the
    // budget/threshold still covers. Material means exposure over
    // 1 MB, or over a tenth of the limit, so a sub-1 MB exposure
    // that nearly exhausts a small budget is not silently dropped.
    const qualifierThreshold = Math.min(MB, ambiguousLimit / 10);
    const qualifier =
      ambiguousEvents > 0 && ambiguousExposure > qualifierThreshold
        ? assume
          ? `; ${ambiguousEvents} ambiguous growth event(s) counted at full file size (--assume-rewrite-on-mtime), exposure ${formatBytes(ambiguousExposure)}`
          : `; note ${ambiguousEvents} ambiguous growth event(s) (append vs rewrite-plus-growth cannot be distinguished by stat): counted writes outside that growth ${formatBytes(countedOutsideAmbiguous)} plus exposure ${formatBytes(ambiguousExposure)} is a combined ${formatBytes(combined)}, inside the ${budgetBytes !== null ? `${formatBytes(budgetBytes)} budget` : `${formatBytes(AMBIGUOUS_GROWTH_NO_BUDGET_BYTES)} no-budget materiality threshold`}`
        : "";
    result.reason =
      (budgetBytes !== null
        ? `estimated at least ${formatBytes(totals.estimatedWrittenBytes)} written in ${opts.seconds}s, inside the ${formatBytes(budgetBytes)} budget (amplification ${amp.toFixed(1)}x)`
        : `no rewrite events; estimated ${formatBytes(totals.estimatedWrittenBytes)} written for ${formatBytes(totals.netGrowthBytes)} net growth (amplification ${amp.toFixed(1)}x)`) +
      qualifier;
  }
  return result;
}

// ---------------------------------------------------------------------
// Scan: rewrite-risk inventory of agent log folders.
// ---------------------------------------------------------------------

export const DEFAULT_SCAN_DIRS = [".gemini", ".claude", ".codex", ".cursor"];
// Log-like names, including rotated forms: a.log.1, a.log.12,
// b.jsonl.gz and a.log-20261215 all count, not only a.log itself.
const LOG_LIKE =
  /(\.log|\.jsonl|\.ndjson|-wal|\.wal|\.txt)(\.\d+|-\d{8})?(\.(gz|xz|zst|bz2))?$/i;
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
  symlinksFollowed: number;
  symlinksSkipped: number;
  thresholdBytes: number;
  files: ScanFile[];
  complete: boolean;
  limits: string[];
}

const SCAN_LIMITS = [
  "Scan is a risk inventory: GB/hour is hypothetical (if the file were rewritten once per second). It does not prove any file is being rewritten. Use watch to measure.",
  "File symlinks are followed and their targets counted (once per inode). Log-likeness is judged by the link name, the immediate target name and the resolved realpath name, so an extensionless link, or a chain of links, to a large .log still counts as a log; rotated names such as a.log.1 and b.jsonl.gz also count as log-like. Directory symlinks are not followed and broken links cannot be counted; either one makes the verdict REVIEW, never a silent PASS.",
];

export function scanDirs(
  dirs: string[],
  opts: {
    thresholdMb: number;
    top: number;
    explicit: boolean;
    maxFiles?: number;
  },
): ScanResult {
  const maxScanFiles = opts.maxFiles ?? MAX_SCAN_FILES;
  const thresholdBytes = opts.thresholdMb * MB;
  const dirsScanned: string[] = [];
  const dirsSkipped: string[] = [];
  const found: ScanFile[] = [];
  let filesSeen = 0;
  let capped = false;
  let unreadable = 0;
  let symlinksFollowed = 0;
  let symlinksSkipped = 0;
  const seenInodes = new Set<string>();

  for (const dir of dirs) {
    if (!existsSync(dir)) {
      if (opts.explicit) {
        return {
          verdict: "UNKNOWN",
          reason: `directory not found: ${dir}`,
          dirsScanned,
          dirsSkipped,
          filesSeen,
          symlinksFollowed,
          symlinksSkipped,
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
        let fileStat = st;
        let viaSymlink = false;
        let targetName = "";
        let resolvedName = "";
        if (st.isSymbolicLink()) {
          let target;
          try {
            target = statSync(full);
          } catch {
            symlinksSkipped += 1;
            continue;
          }
          if (!target.isFile()) {
            symlinksSkipped += 1;
            continue;
          }
          viaSymlink = true;
          fileStat = target;
          try {
            // The target name is part of log-likeness: an
            // extensionless link (for example "current") to a large
            // real.log is still a large log. The resolved realpath
            // name matters too: a chain current -> link2 -> real.log
            // has no log-like name until the final target.
            targetName = basename(readlinkSync(full));
          } catch {
            targetName = "";
          }
          try {
            resolvedName = basename(realpathSync(full));
          } catch {
            resolvedName = "";
          }
        } else if (st.isDirectory()) {
          stack.push(full);
          continue;
        } else if (!st.isFile()) {
          continue;
        }
        const inodeKey = `${fileStat.dev}:${fileStat.ino}`;
        if (seenInodes.has(inodeKey)) continue;
        seenInodes.add(inodeKey);
        if (viaSymlink) symlinksFollowed += 1;
        filesSeen += 1;
        if (filesSeen > maxScanFiles) {
          capped = true;
          continue;
        }
        const logLike =
          LOG_LIKE.test(entry) ||
          (targetName !== "" && LOG_LIKE.test(targetName)) ||
          (resolvedName !== "" && LOG_LIKE.test(resolvedName));
        if (
          fileStat.size >= Math.min(thresholdBytes, MB) ||
          (logLike && fileStat.size >= thresholdBytes)
        ) {
          found.push({
            path: full,
            sizeBytes: fileStat.size,
            logLike,
            hypotheticalGbPerHour: hypotheticalRewriteGbPerHour(fileStat.size),
            overThreshold: logLike && fileStat.size > thresholdBytes,
          });
        }
      }
    }
  }

  found.sort((a, b) => b.sizeBytes - a.sizeBytes);
  const over = found.filter((f) => f.overThreshold);
  const complete = !capped && unreadable === 0 && symlinksSkipped === 0;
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
      ? `scan capped at ${maxScanFiles} files; results are partial`
      : symlinksSkipped > 0
        ? `${symlinksSkipped} symlink(s) were not followed (directory or broken links); logs behind them are not counted, so this is not a clean PASS`
        : "some entries could not be read; results may be partial";
  }
  return {
    verdict,
    reason,
    dirsScanned,
    dirsSkipped,
    filesSeen,
    symlinksFollowed,
    symlinksSkipped,
    thresholdBytes,
    files: found.slice(0, opts.top),
    complete,
    limits: SCAN_LIMITS,
  };
}

export function defaultScanDirs(): string[] {
  return DEFAULT_SCAN_DIRS.map((d) => join(homedir(), d));
}
