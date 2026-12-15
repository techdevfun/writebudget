import { test } from "node:test";
import assert from "node:assert/strict";
import {
  amplification,
  diffSnapshots,
  exitCodeFor,
  formatBytes,
  hypotheticalRewriteGbPerHour,
  parseProcIo,
  scanDirs,
  watchProcesses,
  MB,
  GB,
} from "../dist/core.js";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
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
