import { test } from "node:test";
import assert from "node:assert/strict";
import {
  amplification,
  combinedCountedPlusExposure,
  diffSnapshots,
  exitCodeFor,
  formatBytes,
  hypotheticalRewriteGbPerHour,
  parseProcIo,
  procReadErrorReason,
  readProcIo,
  scanDirs,
  snapshotDir,
  watchDir,
  watchProcesses,
  MB,
  GB,
} from "../dist/core.js";
import {
  mkdtempSync,
  writeFileSync,
  appendFileSync,
  mkdirSync,
  symlinkSync,
  renameSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("parseProcIo reads write_bytes and friends", () => {
  const io = parseProcIo(
    [
      "rchar: 1000",
      "wchar: 2000",
      "syscr: 3",
      "syscw: 4",
      "read_bytes: 4096",
      "write_bytes: 8192",
      "cancelled_write_bytes: 512",
      "",
    ].join("\n"),
  );
  assert.deepEqual(io, {
    writeBytes: 8192,
    cancelledWriteBytes: 512,
    wchar: 2000,
    readBytes: 4096,
  });
});

test("parseProcIo returns null without write_bytes (never invents)", () => {
  assert.equal(parseProcIo("rchar: 1\nwchar: 2\n"), null);
  assert.equal(parseProcIo(""), null);
  assert.equal(parseProcIo("write_bytes: not-a-number\n"), null);
});

test("formatBytes scales and keeps sign", () => {
  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(1536), "1.50 KB");
  assert.equal(formatBytes(25 * MB), "25.0 MB");
  assert.equal(formatBytes(287 * GB), "287 GB");
  assert.equal(formatBytes(-2048), "-2.00 KB");
});

test("amplification is written per net byte, floored denominator", () => {
  assert.equal(amplification(100, 100), 1);
  assert.equal(amplification(1000, 10), 100);
  assert.equal(amplification(500, 0), 500);
  assert.equal(amplification(500, -200), 500);
  assert.equal(amplification(0, 0), 0);
});

test("hypothetical rewrite cost: 25 MB once per second", () => {
  const gbPerHour = hypotheticalRewriteGbPerHour(25 * MB);
  assert.ok(Math.abs(gbPerHour - 87.89) < 0.1, `got ${gbPerHour}`);
});

test("exit codes: PASS 0, OVER/REVIEW 1, UNKNOWN 2", () => {
  assert.equal(exitCodeFor("PASS"), 0);
  assert.equal(exitCodeFor("OVER"), 1);
  assert.equal(exitCodeFor("REVIEW"), 1);
  assert.equal(exitCodeFor("UNKNOWN"), 2);
});

const state = (size, mtimeMs, ino) => ({ size, mtimeMs, ino });

test("diffSnapshots: append growth counts only the growth", () => {
  const prev = new Map([["a.log", state(1000, 1, 7)]]);
  const curr = new Map([["a.log", state(1100, 2, 7)]]);
  const diff = diffSnapshots(prev, curr, false);
  assert.equal(diff.estimatedWrittenBytes, 100);
  assert.equal(diff.netGrowthBytes, 100);
  assert.equal(diff.truncations, 0);
});

test("diffSnapshots: truncation dip then regrowth counts the rewrite", () => {
  const before = new Map([["a.log", state(25 * MB, 1, 7)]]);
  const dipped = new Map([["a.log", state(0, 2, 7)]]);
  const regrown = new Map([["a.log", state(25 * MB + 6, 3, 7)]]);
  const d1 = diffSnapshots(before, dipped, false);
  const d2 = diffSnapshots(dipped, regrown, false);
  assert.equal(d1.truncations, 1);
  assert.equal(d1.netGrowthBytes, -25 * MB);
  assert.equal(d2.estimatedWrittenBytes, 25 * MB + 6);
  const totalWritten = d1.estimatedWrittenBytes + d2.estimatedWrittenBytes;
  const totalNet = d1.netGrowthBytes + d2.netGrowthBytes;
  assert.equal(totalNet, 6);
  assert.ok(amplification(totalWritten, totalNet) > 1000000);
});

test("diffSnapshots: partial shrink counts current size as rewritten", () => {
  const prev = new Map([["a.log", state(1000, 1, 7)]]);
  const curr = new Map([["a.log", state(400, 2, 7)]]);
  const diff = diffSnapshots(prev, curr, false);
  assert.equal(diff.truncations, 1);
  assert.equal(diff.estimatedWrittenBytes, 400);
  assert.equal(diff.netGrowthBytes, -600);
});

test("diffSnapshots: inode change is a replacement write", () => {
  const prev = new Map([["a.log", state(1000, 1, 7)]]);
  const curr = new Map([["a.log", state(1000, 2, 8)]]);
  const diff = diffSnapshots(prev, curr, false);
  assert.equal(diff.replacements, 1);
  assert.equal(diff.estimatedWrittenBytes, 1000);
  assert.equal(diff.netGrowthBytes, 0);
});

test("diffSnapshots: same-size mtime rewrite only counts when opted in", () => {
  const prev = new Map([["a.log", state(1000, 1, 7)]]);
  const curr = new Map([["a.log", state(1000, 2, 7)]]);
  const off = diffSnapshots(prev, curr, false);
  assert.equal(off.sameSizeRewrites, 1);
  assert.equal(off.estimatedWrittenBytes, 0);
  const on = diffSnapshots(prev, curr, true);
  assert.equal(on.estimatedWrittenBytes, 1000);
});

test("diffSnapshots: created and deleted files", () => {
  const prev = new Map([["old.log", state(500, 1, 7)]]);
  const curr = new Map([["new.log", state(300, 2, 8)]]);
  const diff = diffSnapshots(prev, curr, false);
  assert.equal(diff.created, 1);
  assert.equal(diff.deleted, 1);
  assert.equal(diff.estimatedWrittenBytes, 300);
  assert.equal(diff.netGrowthBytes, -200);
});

test("scanDirs flags a log over threshold as REVIEW with hypothetical", () => {
  const dir = mkdtempSync(join(tmpdir(), "wb-scan-"));
  mkdirSync(join(dir, "tasks"));
  writeFileSync(join(dir, "tasks", "task-1.log"), "x".repeat(2 * MB));
  writeFileSync(join(dir, "small.jsonl"), "y".repeat(100));
  const result = scanDirs([dir], { thresholdMb: 1, top: 20, explicit: true });
  assert.equal(result.verdict, "REVIEW");
  assert.equal(result.files[0].overThreshold, true);
  assert.ok(result.files[0].hypotheticalGbPerHour > 7);
  assert.match(result.reason, /hypothetical/);
});

test("scanDirs passes when logs are under threshold", () => {
  const dir = mkdtempSync(join(tmpdir(), "wb-scan-"));
  writeFileSync(join(dir, "task-1.log"), "x".repeat(1000));
  const result = scanDirs([dir], { thresholdMb: 10, top: 20, explicit: true });
  assert.equal(result.verdict, "PASS");
});

test("scanDirs explicit missing dir is UNKNOWN, default missing is skipped", () => {
  const missing = join(tmpdir(), "wb-definitely-missing-xyz");
  const explicit = scanDirs([missing], {
    thresholdMb: 10,
    top: 5,
    explicit: true,
  });
  assert.equal(explicit.verdict, "UNKNOWN");
  const implicit = scanDirs([missing], {
    thresholdMb: 10,
    top: 5,
    explicit: false,
  });
  assert.equal(implicit.verdict, "UNKNOWN"); // nothing scanned at all
  assert.deepEqual(implicit.dirsSkipped, [missing]);
});

test("watchProcesses on non-Linux is UNKNOWN, never invented numbers", async () => {
  const result = await watchProcesses([process.pid], {
    seconds: 0.2,
    intervalMs: 50,
    platform: "darwin",
  });
  assert.equal(result.verdict, "UNKNOWN");
  assert.equal(result.totalWrittenBytes, 0);
  assert.match(result.reason, /Linux/);
});

test("watchProcesses with a dead pid is UNKNOWN", async () => {
  const result = await watchProcesses([999999], {
    seconds: 0.2,
    intervalMs: 50,
  });
  assert.equal(result.verdict, "UNKNOWN");
});

test("procReadErrorReason maps permission and not-found codes", () => {
  assert.equal(procReadErrorReason("EACCES"), "permission");
  assert.equal(procReadErrorReason("EPERM"), "permission");
  assert.equal(procReadErrorReason("ENOENT"), "not-found");
  assert.equal(procReadErrorReason("ESRCH"), "not-found");
  assert.equal(procReadErrorReason("EIO"), "error");
});

test("readProcIo on a fake proc root: unparsable and missing", () => {
  const root = mkdtempSync(join(tmpdir(), "wb-proc-"));
  mkdirSync(join(root, "4242"));
  writeFileSync(join(root, "4242", "io"), "rchar: 1\n");
  const bad = readProcIo(4242, root);
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, "unparsable");
  const missing = readProcIo(7777, root);
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, "not-found");
});

function fakeProc(io) {
  const root = mkdtempSync(join(tmpdir(), "wb-proc-"));
  mkdirSync(join(root, "4242"));
  writeFileSync(join(root, "4242", "cmdline"), "fake-writer\0");
  const write = (v) =>
    writeFileSync(
      join(root, "4242", "io"),
      `wchar: ${v.wchar}\nwrite_bytes: ${v.writeBytes}\ncancelled_write_bytes: 0\nread_bytes: 0\n`,
    );
  write(io);
  return { root, write };
}

test("watchProcesses counter decrease is UNKNOWN (fake proc)", async () => {
  const proc = fakeProc({ wchar: 10 * MB, writeBytes: 10 * MB });
  setTimeout(() => proc.write({ wchar: 11 * MB, writeBytes: 1 * MB }), 120);
  const result = await watchProcesses([4242], {
    seconds: 0.5,
    intervalMs: 50,
    procRoot: proc.root,
  });
  assert.equal(result.verdict, "UNKNOWN");
  assert.match(result.reason, /backwards/);
});

test("watchProcesses tmpfs-style logical writes, no budget, is REVIEW", async () => {
  const proc = fakeProc({ wchar: 0, writeBytes: 0 });
  setTimeout(() => proc.write({ wchar: 20 * MB, writeBytes: 0 }), 120);
  const result = await watchProcesses([4242], {
    seconds: 0.5,
    intervalMs: 50,
    procRoot: proc.root,
  });
  assert.equal(result.verdict, "REVIEW");
  assert.equal(result.totalWrittenBytes, 0);
  assert.match(result.reason, /logical writes were 20\.0 MB/);
  assert.doesNotMatch(result.reason, /^wrote 0 B/);
});

test("watchProcesses small logical excess still PASSes, qualified", async () => {
  const proc = fakeProc({ wchar: 0, writeBytes: 0 });
  setTimeout(() => proc.write({ wchar: 100 * 1024, writeBytes: 0 }), 120);
  const result = await watchProcesses([4242], {
    seconds: 0.5,
    intervalMs: 50,
    procRoot: proc.root,
  });
  assert.equal(result.verdict, "PASS");
  assert.match(result.reason, /logical writes 100 KB/);
});

test("diffSnapshots reports same-size rewrite file-size exposure", () => {
  const prev = new Map([["a.log", state(2 * MB, 1, 7)]]);
  const curr = new Map([["a.log", state(2 * MB, 2, 7)]]);
  const diff = diffSnapshots(prev, curr, false);
  assert.equal(diff.sameSizeRewrites, 1);
  assert.equal(diff.sameSizeRewriteFileBytes, 2 * MB);
  assert.equal(diff.estimatedWrittenBytes, 0);
});

test("snapshotDir follows file symlinks, dedupes inode, counts skipped", () => {
  const outside = mkdtempSync(join(tmpdir(), "wb-outside-"));
  const dir = mkdtempSync(join(tmpdir(), "wb-links-"));
  writeFileSync(join(outside, "real.log"), "x".repeat(2 * MB));
  writeFileSync(join(dir, "plain.log"), "y".repeat(100));
  symlinkSync(join(outside, "real.log"), join(dir, "task.log"));
  symlinkSync(join(dir, "plain.log"), join(dir, "alias.log"));
  symlinkSync(outside, join(dir, "dir-link"));
  symlinkSync(join(outside, "gone.log"), join(dir, "broken.log"));
  const snap = snapshotDir(dir);
  assert.equal(snap.symlinksFollowed, 2);
  assert.equal(snap.symlinksSkipped, 2);
  // real.log via link + plain.log once (alias deduped by inode).
  assert.equal(snap.files.size, 2);
  assert.equal(snap.files.get(join(dir, "task.log")).size, 2 * MB);
});

test("scanDirs counts a log behind a file symlink", () => {
  const outside = mkdtempSync(join(tmpdir(), "wb-outside-"));
  const dir = mkdtempSync(join(tmpdir(), "wb-links-"));
  writeFileSync(join(outside, "real.log"), "x".repeat(2 * MB));
  symlinkSync(join(outside, "real.log"), join(dir, "task.log"));
  const result = scanDirs([dir], {
    thresholdMb: 1,
    top: 20,
    explicit: true,
  });
  assert.equal(result.verdict, "REVIEW");
  assert.equal(result.symlinksFollowed, 1);
  assert.ok(result.files.some((f) => f.overThreshold));
});

test("scanDirs directory or broken symlink is REVIEW, never silent PASS", () => {
  const outside = mkdtempSync(join(tmpdir(), "wb-outside-"));
  const dir = mkdtempSync(join(tmpdir(), "wb-links-"));
  writeFileSync(join(outside, "real.log"), "x".repeat(2 * MB));
  symlinkSync(outside, join(dir, "dir-link"));
  const result = scanDirs([dir], {
    thresholdMb: 10,
    top: 20,
    explicit: true,
  });
  assert.equal(result.verdict, "REVIEW");
  assert.equal(result.symlinksSkipped, 1);
  assert.match(result.reason, /not followed/);
});

test("watchDir broken symlink is REVIEW", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wb-links-"));
  symlinkSync(join(dir, "gone.log"), join(dir, "broken.log"));
  const result = await watchDir(dir, { seconds: 0.3, intervalMs: 50 });
  assert.equal(result.verdict, "REVIEW");
  assert.equal(result.symlinksSkipped, 1);
  assert.equal(result.complete, false);
});

test("capped inventory: snapshot, watchDir and scan all degrade", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wb-capped-"));
  for (const name of ["a.log", "b.log", "c.log"]) {
    writeFileSync(join(dir, name), "x".repeat(100));
  }
  const snap = snapshotDir(dir, 2);
  assert.equal(snap.capped, true);
  assert.equal(snap.files.size, 2);
  const watched = await watchDir(dir, {
    seconds: 0.3,
    intervalMs: 50,
    maxInventoryFiles: 2,
  });
  assert.equal(watched.verdict, "REVIEW");
  assert.match(watched.reason, /capped at 2 files/);
  const scanned = scanDirs([dir], {
    thresholdMb: 10,
    top: 20,
    explicit: true,
    maxFiles: 1,
  });
  assert.equal(scanned.verdict, "REVIEW");
  assert.match(scanned.reason, /capped at 1 files/);
});

test("diffSnapshots: growth on an existing file is ambiguous exposure", () => {
  // The issue #1641 shape: a 2 MB log grows by 100 B. That is either
  // an append (100 B written) or a full truncate-rewrite (2 MB
  // written); stat data cannot tell them apart.
  const prev = new Map([["a.log", state(2 * MB, 1, 7)]]);
  const curr = new Map([["a.log", state(2 * MB + 100, 2, 7)]]);
  const off = diffSnapshots(prev, curr, false);
  assert.equal(off.ambiguousGrowthEvents, 1);
  assert.equal(off.ambiguousGrowthBytes, 100);
  assert.equal(off.ambiguousGrowthExposureBytes, 2 * MB + 100);
  assert.equal(off.estimatedWrittenBytes, 100);
  assert.equal(off.sameSizeRewrites, 0);
  const on = diffSnapshots(prev, curr, true);
  assert.equal(on.ambiguousGrowthEvents, 1);
  assert.equal(on.ambiguousGrowthExposureBytes, 2 * MB + 100);
  // With the opt-in flag the event counts at full file size.
  assert.equal(on.estimatedWrittenBytes, 2 * MB + 100);
});

test("diffSnapshots: growth from empty is not ambiguous", () => {
  const prev = new Map([["a.log", state(0, 1, 7)]]);
  const curr = new Map([["a.log", state(2 * MB, 2, 7)]]);
  const diff = diffSnapshots(prev, curr, false);
  assert.equal(diff.ambiguousGrowthEvents, 0);
  assert.equal(diff.ambiguousGrowthExposureBytes, 0);
  assert.equal(diff.estimatedWrittenBytes, 2 * MB);
});

test("diffSnapshots: small-file growth exposure stays small", () => {
  const prev = new Map([["a.log", state(1000, 1, 7)]]);
  const curr = new Map([["a.log", state(1100, 2, 7)]]);
  const diff = diffSnapshots(prev, curr, false);
  assert.equal(diff.ambiguousGrowthEvents, 1);
  assert.equal(diff.ambiguousGrowthExposureBytes, 1100);
  assert.equal(diff.estimatedWrittenBytes, 100);
});

test("scanDirs: extensionless symlink to a large .log is REVIEW", () => {
  const outside = mkdtempSync(join(tmpdir(), "wb-outside-"));
  const dir = mkdtempSync(join(tmpdir(), "wb-links-"));
  writeFileSync(join(outside, "real.log"), "x".repeat(2 * MB));
  symlinkSync(join(outside, "real.log"), join(dir, "current"));
  const result = scanDirs([dir], {
    thresholdMb: 0.01,
    top: 20,
    explicit: true,
  });
  assert.equal(result.verdict, "REVIEW");
  assert.equal(result.symlinksFollowed, 1);
  const file = result.files.find((f) => f.path.endsWith("current"));
  assert.equal(file.logLike, true);
  assert.equal(file.overThreshold, true);
});

test("watchDir: ambiguous growth over budget is REVIEW, small append PASSes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wb-ambig-"));
  const log = join(dir, "task.log");
  writeFileSync(log, Buffer.alloc(2 * MB, "x"));
  const timer = setInterval(() => appendFileSync(log, "y".repeat(100)), 100);
  try {
    const result = await watchDir(dir, {
      seconds: 1.2,
      intervalMs: 25,
      budgetMb: 5,
    });
    // Even a legit append twin REVIEWs here: exposure (about 2 MB per
    // growth event) exceeds the 5 MB budget and stat cannot prove
    // these were appends, not full rewrites.
    assert.equal(result.verdict, "REVIEW", JSON.stringify(result));
    assert.ok(result.ambiguousGrowthEvents >= 3);
    assert.ok(result.ambiguousGrowthExposureBytes > 5 * MB);
    assert.match(result.reason, /ambiguous growth/);
    assert.match(result.reason, /cannot distinguish an append/);
  } finally {
    clearInterval(timer);
  }
  const smallDir = mkdtempSync(join(tmpdir(), "wb-ambig-small-"));
  const smallLog = join(smallDir, "task.log");
  writeFileSync(smallLog, "x".repeat(10000));
  const smallTimer = setInterval(
    () => appendFileSync(smallLog, "y".repeat(100)),
    100,
  );
  try {
    const small = await watchDir(smallDir, {
      seconds: 1.2,
      intervalMs: 25,
      budgetMb: 5,
    });
    assert.equal(small.verdict, "PASS", JSON.stringify(small));
    assert.ok(small.ambiguousGrowthExposureBytes < 5 * MB);
  } finally {
    clearInterval(smallTimer);
  }
});

test("watchDir: ambiguous growth over 10 MB with no budget is REVIEW", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wb-ambig-nobudget-"));
  const log = join(dir, "task.log");
  writeFileSync(log, Buffer.alloc(2 * MB, "x"));
  const timer = setInterval(() => appendFileSync(log, "y".repeat(100)), 100);
  try {
    const result = await watchDir(dir, { seconds: 1.2, intervalMs: 25 });
    assert.equal(result.verdict, "REVIEW", JSON.stringify(result));
    assert.ok(result.ambiguousGrowthExposureBytes > 10 * MB);
    assert.match(result.reason, /no-budget materiality threshold/);
  } finally {
    clearInterval(timer);
  }
});

test("combinedCountedPlusExposure: boundary equals limit, +1 exceeds", () => {
  // Counted outside ambiguous growth 2.5 MB, counted growth 100 B,
  // exposure 2.5 MB: combined is exactly the 5 MB budget, and
  // "exceed" semantics mean equality does not gate.
  const atBoundary = combinedCountedPlusExposure(2.5 * MB + 100, 100, 2.5 * MB);
  assert.equal(atBoundary, 5 * MB);
  assert.ok(!(atBoundary > 5 * MB));
  assert.ok(
    combinedCountedPlusExposure(2.5 * MB + 101, 100, 2.5 * MB) > 5 * MB,
  );
  // No-budget twin at the 10 MB threshold.
  assert.equal(combinedCountedPlusExposure(5 * MB + 100, 100, 5 * MB), 10 * MB);
  assert.ok(combinedCountedPlusExposure(5 * MB + 101, 100, 5 * MB) > 10 * MB);
  // The counted growth is not double-counted: with no other writes,
  // combined is the exposure alone.
  assert.equal(combinedCountedPlusExposure(100, 100, 2 * MB), 2 * MB);
});

// One ambiguous growth event plus counted writes elsewhere in the
// window. Exposure alone under the limit must not PASS when the
// combined counted-plus-exposure figure exceeds it.
async function combinedCase({ countedMb, logMb, budgetMb, renameIn }) {
  const dir = mkdtempSync(join(tmpdir(), "wb-combined-"));
  const outside = mkdtempSync(join(tmpdir(), "wb-combined-out-"));
  const log = join(dir, "task.log");
  writeFileSync(log, Buffer.alloc(Math.round(logMb * MB) - 100, "x"));
  const countedFile = join(renameIn ? outside : dir, "artefact.bin");
  if (renameIn) {
    writeFileSync(countedFile, Buffer.alloc(Math.round(countedMb * MB), "y"));
  }
  const timer = setTimeout(() => {
    if (renameIn) {
      renameSync(countedFile, join(dir, "artefact.bin"));
    } else {
      writeFileSync(
        join(dir, "artefact.bin"),
        Buffer.alloc(Math.round(countedMb * MB), "y"),
      );
    }
    appendFileSync(log, "z".repeat(100));
  }, 150);
  try {
    return await watchDir(dir, {
      seconds: 0.7,
      intervalMs: 25,
      budgetMb,
    });
  } finally {
    clearTimeout(timer);
  }
}

test("watchDir: counted 4.5 MB + exposure 4.5 MB vs 5 MB budget is REVIEW", async () => {
  const result = await combinedCase({
    countedMb: 4.5,
    logMb: 4.5,
    budgetMb: 5,
  });
  assert.equal(result.verdict, "REVIEW", JSON.stringify(result));
  assert.equal(result.ambiguousGrowthEvents, 1);
  assert.ok(result.combinedCountedPlusExposureBytes > 5 * MB);
  assert.match(result.reason, /counted writes outside that growth/);
  assert.match(result.reason, /combined/);
});

test("watchDir: rename-in 9 MB + exposure 9 MB, no budget, is REVIEW", async () => {
  const result = await combinedCase({
    countedMb: 9,
    logMb: 9,
    renameIn: true,
  });
  assert.equal(result.verdict, "REVIEW", JSON.stringify(result));
  assert.ok(result.combinedCountedPlusExposureBytes > 10 * MB);
  assert.match(result.reason, /no-budget materiality threshold/);
});

test("watchDir: counted 4.9 MB + exposure 0.9 MB vs 5 MB budget is REVIEW", async () => {
  const result = await combinedCase({
    countedMb: 4.9,
    logMb: 0.9,
    budgetMb: 5,
  });
  assert.equal(result.verdict, "REVIEW", JSON.stringify(result));
  assert.ok(result.ambiguousGrowthExposureBytes < MB);
  assert.ok(result.combinedCountedPlusExposureBytes > 5 * MB);
});

test("watchDir: counted 2.5 MB + exposure 2.5 MB vs 5 MB budget PASSes", async () => {
  const result = await combinedCase({
    countedMb: 2.5,
    logMb: 2.5,
    budgetMb: 5,
  });
  assert.equal(result.verdict, "PASS", JSON.stringify(result));
  assert.equal(result.combinedCountedPlusExposureBytes, 5 * MB);
  assert.match(result.reason, /combined 5\.00 MB/);
});

test("watchDir: sub-1 MB exposure near budget still qualifies the PASS", async () => {
  const result = await combinedCase({
    countedMb: 4.0,
    logMb: 0.9,
    budgetMb: 5,
  });
  assert.equal(result.verdict, "PASS", JSON.stringify(result));
  assert.ok(result.ambiguousGrowthExposureBytes < MB);
  assert.match(result.reason, /note 1 ambiguous growth/);
  assert.match(result.reason, /combined 4\.90 MB/);
});

test("watchDir limits disclose poll collapse and invisible shapes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wb-limits-"));
  writeFileSync(join(dir, "a.log"), "x".repeat(100));
  const result = await watchDir(dir, { seconds: 0.2, intervalMs: 50 });
  const limits = result.limits.join("\n");
  assert.match(limits, /at most one full rewrite per observed poll transition/);
  assert.match(limits, /500 times per second/);
  assert.match(limits, /created and deleted entirely between polls/);
  assert.match(limits, /mtime preserved/);
  assert.match(limits, /mid-flight/);
  assert.doesNotMatch(limits, /upper bound|worst-case/i);
});

test("scanDirs: symlink chain to a large .log is REVIEW", () => {
  const outside = mkdtempSync(join(tmpdir(), "wb-chain-out-"));
  const dir = mkdtempSync(join(tmpdir(), "wb-chain-"));
  writeFileSync(join(outside, "real.log"), Buffer.alloc(2 * MB, "x"));
  symlinkSync(join(outside, "real.log"), join(dir, "link2"));
  symlinkSync(join(dir, "link2"), join(dir, "current"));
  const result = scanDirs([dir], {
    thresholdMb: 0.01,
    top: 20,
    explicit: true,
  });
  assert.equal(result.verdict, "REVIEW", JSON.stringify(result));
  const file = result.files.find((f) => f.path.endsWith("current"));
  assert.equal(file.logLike, true);
  assert.equal(file.overThreshold, true);
});

test("scanDirs: rotated log names are log-like", () => {
  const dir = mkdtempSync(join(tmpdir(), "wb-rotated-"));
  writeFileSync(join(dir, "a.log.1"), Buffer.alloc(2 * MB, "x"));
  writeFileSync(join(dir, "b.jsonl.gz"), Buffer.alloc(2 * MB, "x"));
  writeFileSync(join(dir, "c.log-20261215"), Buffer.alloc(2 * MB, "x"));
  const result = scanDirs([dir], {
    thresholdMb: 0.01,
    top: 20,
    explicit: true,
  });
  assert.equal(result.verdict, "REVIEW", JSON.stringify(result));
  for (const name of ["a.log.1", "b.jsonl.gz", "c.log-20261215"]) {
    const file = result.files.find((f) => f.path.endsWith(name));
    assert.equal(file.logLike, true, name);
    assert.equal(file.overThreshold, true, name);
  }
});

test("diffSnapshots assume mode: mid-flight rewrite overcounts 1.5x (disclosed)", () => {
  // One 2 MB rewrite caught mid-flight: seen truncated to 1 MB
  // (counts 1 MB), then regrown to 2 MB (counts the full 2 MB).
  // Total 3,145,728 B for one 2 MB rewrite. This overcount is the
  // documented price of the opt-in mode; pin it so it cannot grow
  // silently.
  const s0 = new Map([["a.log", state(2 * MB, 1, 7)]]);
  const s1 = new Map([["a.log", state(1 * MB, 2, 7)]]);
  const s2 = new Map([["a.log", state(2 * MB, 3, 7)]]);
  const first = diffSnapshots(s0, s1, true);
  const second = diffSnapshots(s1, s2, true);
  assert.equal(first.estimatedWrittenBytes, 1 * MB);
  assert.equal(second.estimatedWrittenBytes, 2 * MB);
  assert.equal(
    first.estimatedWrittenBytes + second.estimatedWrittenBytes,
    3145728,
  );
});
