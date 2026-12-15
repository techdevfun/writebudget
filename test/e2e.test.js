import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  mkdtempSync,
  writeFileSync,
  rmSync,
  symlinkSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(ROOT, "dist", "cli.js");
const isLinux = process.platform === "linux";

function runCli(args, timeoutMs = 30000) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8",
    timeout: timeoutMs,
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function runCliJson(args, timeoutMs = 30000) {
  const { status, stdout, stderr } = runCli([...args, "--json"], timeoutMs);
  return { status, json: JSON.parse(stdout), stderr };
}

test("help and version", () => {
  const help = runCli(["--help"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /write budget for coding agents/);
  const version = runCli(["--version"]);
  assert.equal(version.status, 0);
  assert.match(version.stdout.trim(), /^\d+\.\d+\.\d+$/);
});

test("usage errors exit 64", () => {
  assert.equal(runCli(["watch"]).status, 64);
  assert.equal(runCli(["watch", "--pid", "1", "--dir", "/tmp"]).status, 64);
  assert.equal(runCli(["watch", "--pid", "abc"]).status, 64);
  assert.equal(runCli(["bogus-command"]).status, 64);
  assert.equal(runCli(["scan", "--threshold-mb", "-1"]).status, 64);
});

test("scan fixture agent-logs flags REVIEW at low threshold", () => {
  const { status, json } = runCliJson([
    "scan",
    join(ROOT, "examples", "agent-logs"),
    "--threshold-mb",
    "0.01",
  ]);
  assert.equal(status, 1);
  assert.equal(json.verdict, "REVIEW");
  assert.ok(
    json.files.some((f) => f.overThreshold && f.path.endsWith("task-107.log")),
  );
});

test("scan missing explicit dir is UNKNOWN exit 2", () => {
  const { status, json } = runCliJson([
    "scan",
    join(tmpdir(), "wb-missing-xyz"),
  ]);
  assert.equal(status, 2);
  assert.equal(json.verdict, "UNKNOWN");
});

test("watch --dir on a static directory passes", () => {
  const dir = mkdtempSync(join(tmpdir(), "wb-static-"));
  writeFileSync(join(dir, "task-1.log"), "x".repeat(5000));
  const { status, json } = runCliJson([
    "watch",
    "--dir",
    dir,
    "--seconds",
    "1",
  ]);
  assert.equal(status, 0);
  assert.equal(json.verdict, "PASS");
  assert.equal(json.estimatedWrittenBytes, 0);
});

test("watch --dir catches truncate-rewrite amplification (synthetic)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wb-rewrite-"));
  const sim = spawn(
    process.execPath,
    [join(ROOT, "examples", "rewrite-simulator.mjs"), dir, "6", "2"],
    { stdio: "ignore" },
  );
  try {
    // Let the first full write land, then watch the rewrites.
    await new Promise((resolve) => setTimeout(resolve, 700));
    const { status, json } = runCliJson([
      "watch",
      "--dir",
      dir,
      "--seconds",
      "3",
      "--interval-ms",
      "25",
      "--budget-mb",
      "3",
    ]);
    assert.equal(json.verdict, "OVER", JSON.stringify(json));
    assert.equal(status, 1);
    assert.ok(json.truncations >= 1, `truncations=${json.truncations}`);
    assert.ok(json.amplification > 10, `amplification=${json.amplification}`);
    assert.ok(json.estimatedWrittenBytes > 3 * 1024 * 1024);
  } finally {
    sim.kill();
  }
});

test("watch --dir on append simulator stays near amplification 1", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wb-append-"));
  const sim = spawn(
    process.execPath,
    [join(ROOT, "examples", "append-simulator.mjs"), dir, "6", "2"],
    { stdio: "ignore" },
  );
  try {
    await new Promise((resolve) => setTimeout(resolve, 700));
    // Short window on purpose: the 2 MB log appends every 500 ms, so
    // ambiguous-growth exposure stays under the 10 MB no-budget
    // materiality threshold and the healthy append PASSes (qualified
    // with the exposure it cannot rule out).
    const { status, json } = runCliJson([
      "watch",
      "--dir",
      dir,
      "--seconds",
      "1.2",
      "--interval-ms",
      "25",
    ]);
    assert.equal(json.verdict, "PASS", JSON.stringify(json));
    assert.equal(status, 0);
    assert.equal(json.truncations, 0);
    assert.ok(json.amplification < 2, `amplification=${json.amplification}`);
    assert.ok(
      json.ambiguousGrowthExposureBytes < 10 * 1024 * 1024,
      `exposure=${json.ambiguousGrowthExposureBytes}`,
    );
  } finally {
    sim.kill();
  }
});

test("watch --dir missing directory is UNKNOWN exit 2", () => {
  const { status, json } = runCliJson([
    "watch",
    "--dir",
    join(tmpdir(), "wb-missing-xyz"),
    "--seconds",
    "1",
  ]);
  assert.equal(status, 2);
  assert.equal(json.verdict, "UNKNOWN");
});

test(
  "watch --pid measures real writes and enforces budget (Linux)",
  { skip: !isLinux && "needs Linux /proc" },
  async () => {
    const dir = mkdtempSync(join(ROOT, ".wb-writer-"));
    const writer = spawn(
      process.execPath,
      [join(ROOT, "examples", "writer.mjs"), join(dir, "out.bin"), "30", "8"],
      { stdio: "ignore" },
    );
    try {
      await new Promise((resolve) => setTimeout(resolve, 300));
      const over = runCliJson([
        "watch",
        "--pid",
        String(writer.pid),
        "--seconds",
        "2",
        "--interval-ms",
        "200",
        "--budget-mb",
        "5",
      ]);
      assert.equal(over.json.verdict, "OVER", JSON.stringify(over.json));
      assert.equal(over.status, 1);
      assert.ok(
        over.json.totalWrittenBytes > 5 * 1024 * 1024,
        `written=${over.json.totalWrittenBytes}`,
      );
    } finally {
      writer.kill();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  "watch --match finds the writer; no match is UNKNOWN (Linux)",
  { skip: !isLinux && "needs Linux /proc" },
  async () => {
    const dir = mkdtempSync(join(ROOT, ".wb-match-"));
    const marker = `wb-marker-${Date.now()}.bin`;
    const writer = spawn(
      process.execPath,
      [join(ROOT, "examples", "writer.mjs"), join(dir, marker), "20", "8"],
      { stdio: "ignore" },
    );
    try {
      await new Promise((resolve) => setTimeout(resolve, 300));
      const found = runCliJson([
        "watch",
        "--match",
        marker,
        "--seconds",
        "1.5",
        "--interval-ms",
        "200",
        "--budget-mb",
        "1000",
      ]);
      assert.equal(found.json.verdict, "PASS", JSON.stringify(found.json));
      assert.equal(found.status, 0);
      assert.ok(found.json.totalWrittenBytes > 0);
    } finally {
      writer.kill();
      rmSync(dir, { recursive: true, force: true });
    }
    const none = runCliJson([
      "watch",
      "--match",
      "wb-no-such-process-xyz",
      "--seconds",
      "1",
    ]);
    assert.equal(none.status, 2);
    assert.equal(none.json.verdict, "UNKNOWN");
  },
);

test(
  "watch --pid nonexistent is UNKNOWN exit 2 (Linux)",
  { skip: !isLinux && "needs Linux /proc" },
  () => {
    const { status, json } = runCliJson([
      "watch",
      "--pid",
      "999999",
      "--seconds",
      "1",
    ]);
    assert.equal(status, 2);
    assert.equal(json.verdict, "UNKNOWN");
  },
);

// Child-process rewriters: spawnSync in runCli blocks this process, so
// the rewriting must happen in a child, exactly like a real agent.
function spawnRewriter(file, mode, sizeMb = 2, everyMs = 200) {
  const code = `
    const fs = require("node:fs");
    const file = process.argv[1];
    const mode = process.argv[2];
    const buf = Buffer.alloc(${sizeMb} * 1024 * 1024, "x");
    setInterval(() => {
      if (mode === "fast") {
        fs.writeFileSync(file, buf);
      } else {
        const fd = fs.openSync(file, "r+");
        fs.writeSync(fd, buf, 0, buf.length, 0);
        fs.closeSync(fd);
      }
    }, ${everyMs});
  `;
  return spawn(process.execPath, ["-e", code, file, mode], {
    stdio: "ignore",
  });
}

test("watch --dir budget: fast one-shot rewrite is REVIEW or OVER, never PASS", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wb-fast-"));
  const log = join(dir, "task.log");
  writeFileSync(log, Buffer.alloc(2 * 1024 * 1024, "x"));
  const child = spawnRewriter(log, "fast");
  try {
    await new Promise((resolve) => setTimeout(resolve, 300));
    const { status, json } = runCliJson([
      "watch",
      "--dir",
      dir,
      "--seconds",
      "2",
      "--interval-ms",
      "50",
      "--budget-mb",
      "5",
    ]);
    // REVIEW when rewrites finish between polls (same-size mtime
    // change, bytes not counted); OVER when polls catch truncation
    // dips and the counted estimate itself exceeds the budget.
    assert.ok(
      json.verdict === "REVIEW" || json.verdict === "OVER",
      JSON.stringify(json),
    );
    assert.equal(status, 1);
    assert.ok(
      json.uncountedSameSizeRewrites >= 1 || json.truncations >= 1,
      JSON.stringify(json),
    );
    if (json.verdict === "REVIEW") assert.match(json.reason, /not counted/);
  } finally {
    child.kill();
  }
});

test("watch --dir budget: same-size in-place rewrite is REVIEW", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wb-inplace-"));
  const log = join(dir, "task.log");
  writeFileSync(log, Buffer.alloc(2 * 1024 * 1024, "x"));
  const child = spawnRewriter(log, "inplace");
  try {
    await new Promise((resolve) => setTimeout(resolve, 300));
    const { status, json } = runCliJson([
      "watch",
      "--dir",
      dir,
      "--seconds",
      "2",
      "--interval-ms",
      "50",
      "--budget-mb",
      "5",
    ]);
    assert.equal(json.verdict, "REVIEW", JSON.stringify(json));
    assert.equal(status, 1);
    assert.ok(json.uncountedSameSizeRewrites >= 1, JSON.stringify(json));
  } finally {
    child.kill();
  }
});

test("watch --dir budget + assume-rewrite-on-mtime: fast rewrite is OVER", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wb-fast-assume-"));
  const log = join(dir, "task.log");
  writeFileSync(log, Buffer.alloc(2 * 1024 * 1024, "x"));
  const child = spawnRewriter(log, "fast");
  try {
    await new Promise((resolve) => setTimeout(resolve, 300));
    const { status, json } = runCliJson([
      "watch",
      "--dir",
      dir,
      "--seconds",
      "2",
      "--interval-ms",
      "50",
      "--budget-mb",
      "5",
      "--assume-rewrite-on-mtime",
    ]);
    assert.equal(json.verdict, "OVER", JSON.stringify(json));
    assert.equal(status, 1);
    assert.ok(json.estimatedWrittenBytes > 5 * 1024 * 1024);
  } finally {
    child.kill();
  }
});

test("watch --dir follows a symlinked log and catches its rewrites", async () => {
  const outside = mkdtempSync(join(tmpdir(), "wb-outside-"));
  const dir = mkdtempSync(join(tmpdir(), "wb-links-"));
  const target = join(outside, "real.log");
  writeFileSync(target, Buffer.alloc(2 * 1024 * 1024, "x"));
  symlinkSync(target, join(dir, "task.log"));
  const child = spawnRewriter(target, "fast");
  try {
    await new Promise((resolve) => setTimeout(resolve, 300));
    const { status, json } = runCliJson([
      "watch",
      "--dir",
      dir,
      "--seconds",
      "2",
      "--interval-ms",
      "50",
      "--budget-mb",
      "5",
    ]);
    assert.ok(
      json.verdict === "REVIEW" || json.verdict === "OVER",
      JSON.stringify(json),
    );
    assert.equal(status, 1);
    assert.ok(json.symlinksFollowed >= 1, JSON.stringify(json));
    assert.ok(
      json.uncountedSameSizeRewrites >= 1 || json.truncations >= 1,
      JSON.stringify(json),
    );
  } finally {
    child.kill();
  }
});

test("scan counts a large log behind a file symlink", () => {
  const outside = mkdtempSync(join(tmpdir(), "wb-outside-"));
  const dir = mkdtempSync(join(tmpdir(), "wb-links-"));
  writeFileSync(join(outside, "real.log"), Buffer.alloc(2 * 1024 * 1024, "x"));
  symlinkSync(join(outside, "real.log"), join(dir, "task.log"));
  const { status, json } = runCliJson(["scan", dir, "--threshold-mb", "1"]);
  assert.equal(json.verdict, "REVIEW", JSON.stringify(json));
  assert.equal(status, 1);
  assert.equal(json.symlinksFollowed, 1);
});

test(
  "watch --pid tmpfs writer without budget is REVIEW, not wrote-0 PASS (Linux)",
  { skip: (!isLinux || !existsSync("/dev/shm")) && "needs Linux /dev/shm" },
  async () => {
    const file = join("/dev/shm", `wb-tmpfs-${process.pid}.bin`);
    const writer = spawn(
      process.execPath,
      [join(ROOT, "examples", "writer.mjs"), file, "20", "8"],
      { stdio: "ignore" },
    );
    try {
      await new Promise((resolve) => setTimeout(resolve, 300));
      const { status, json } = runCliJson([
        "watch",
        "--pid",
        String(writer.pid),
        "--seconds",
        "1.5",
        "--interval-ms",
        "200",
      ]);
      assert.equal(json.verdict, "REVIEW", JSON.stringify(json));
      assert.equal(status, 1);
      assert.ok(json.totalLogicalWriteBytes > 5 * 1024 * 1024);
      assert.match(json.reason, /logical writes were/);
    } finally {
      writer.kill();
      rmSync(file, { force: true });
    }
  },
);

// Growing truncate-rewrite: the log is rewritten in full every 200 ms
// and grows by 100 B each time (the issue #1641 shape). About 20 MB
// is written in 2 s against a 5 MB budget; growth counted as append
// only would PASS, so the ambiguous-growth exposure must gate it.
function spawnGrowingRewriter(file, sizeMb = 2, everyMs = 200) {
  const code = `
    const fs = require("node:fs");
    const file = process.argv[1];
    let size = ${sizeMb} * 1024 * 1024;
    setInterval(() => {
      size += 100;
      fs.writeFileSync(file, Buffer.alloc(size, "x"));
    }, ${everyMs});
  `;
  return spawn(process.execPath, ["-e", code, file], { stdio: "ignore" });
}

function spawnAppender(file, everyMs = 200) {
  const code = `
    const fs = require("node:fs");
    const file = process.argv[1];
    setInterval(() => fs.appendFileSync(file, "y".repeat(100)), ${everyMs});
  `;
  return spawn(process.execPath, ["-e", code, file], { stdio: "ignore" });
}

test("watch --dir budget: growing truncate-rewrite is REVIEW or OVER, never PASS", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wb-growing-"));
  const log = join(dir, "task.log");
  writeFileSync(log, Buffer.alloc(2 * 1024 * 1024, "x"));
  const child = spawnGrowingRewriter(log);
  try {
    await new Promise((resolve) => setTimeout(resolve, 300));
    const { status, json } = runCliJson([
      "watch",
      "--dir",
      dir,
      "--seconds",
      "2",
      "--interval-ms",
      "50",
      "--budget-mb",
      "5",
    ]);
    // REVIEW when only ambiguous growth is seen; OVER when polls
    // also catch truncation dips and the counted estimate itself
    // exceeds the budget. Either gates; PASS would be the failure.
    assert.ok(
      json.verdict === "REVIEW" || json.verdict === "OVER",
      JSON.stringify(json),
    );
    assert.equal(status, 1);
    assert.ok(json.ambiguousGrowthEvents >= 3, JSON.stringify(json));
    assert.ok(
      json.ambiguousGrowthExposureBytes > 5 * 1024 * 1024,
      JSON.stringify(json),
    );
    assert.match(json.reason, /ambiguous growth/);
  } finally {
    child.kill();
  }
});

test("watch --dir budget + assume-rewrite-on-mtime: growing rewrite is OVER", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wb-growing-assume-"));
  const log = join(dir, "task.log");
  writeFileSync(log, Buffer.alloc(2 * 1024 * 1024, "x"));
  const child = spawnGrowingRewriter(log);
  try {
    await new Promise((resolve) => setTimeout(resolve, 300));
    const { status, json } = runCliJson([
      "watch",
      "--dir",
      dir,
      "--seconds",
      "2",
      "--interval-ms",
      "50",
      "--budget-mb",
      "5",
      "--assume-rewrite-on-mtime",
    ]);
    assert.equal(json.verdict, "OVER", JSON.stringify(json));
    assert.equal(status, 1);
    assert.ok(json.estimatedWrittenBytes > 5 * 1024 * 1024);
  } finally {
    child.kill();
  }
});

test("watch --dir budget: legit append to a small file still PASSes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wb-append-small-"));
  const log = join(dir, "task.log");
  writeFileSync(log, "x".repeat(10000));
  const child = spawnAppender(log);
  try {
    await new Promise((resolve) => setTimeout(resolve, 300));
    const { status, json } = runCliJson([
      "watch",
      "--dir",
      dir,
      "--seconds",
      "2",
      "--interval-ms",
      "50",
      "--budget-mb",
      "5",
    ]);
    assert.equal(json.verdict, "PASS", JSON.stringify(json));
    assert.equal(status, 0);
    assert.ok(json.ambiguousGrowthExposureBytes < 5 * 1024 * 1024);
  } finally {
    child.kill();
  }
});

test("watch --dir budget: legit append to a large log REVIEWs (twin case)", async () => {
  // Same stat trace as the growing rewrite: the tool cannot prove
  // these growths were appends, so exposure over budget is REVIEW.
  // This trade-off is disclosed in the README, not hidden.
  const dir = mkdtempSync(join(tmpdir(), "wb-append-large-"));
  const log = join(dir, "task.log");
  writeFileSync(log, Buffer.alloc(2 * 1024 * 1024, "x"));
  const child = spawnAppender(log);
  try {
    await new Promise((resolve) => setTimeout(resolve, 300));
    const { status, json } = runCliJson([
      "watch",
      "--dir",
      dir,
      "--seconds",
      "2",
      "--interval-ms",
      "50",
      "--budget-mb",
      "5",
    ]);
    assert.equal(json.verdict, "REVIEW", JSON.stringify(json));
    assert.equal(status, 1);
    assert.ok(json.ambiguousGrowthExposureBytes > 5 * 1024 * 1024);
    assert.match(json.reason, /cannot distinguish an append/);
  } finally {
    child.kill();
  }
});

test("scan: extensionless symlink to a large .log is REVIEW", () => {
  const outside = mkdtempSync(join(tmpdir(), "wb-outside-"));
  const dir = mkdtempSync(join(tmpdir(), "wb-links-"));
  writeFileSync(join(outside, "real.log"), Buffer.alloc(2 * 1024 * 1024, "x"));
  symlinkSync(join(outside, "real.log"), join(dir, "current"));
  const { status, json } = runCliJson(["scan", dir, "--threshold-mb", "0.01"]);
  assert.equal(json.verdict, "REVIEW", JSON.stringify(json));
  assert.equal(status, 1);
  assert.equal(json.symlinksFollowed, 1);
  const file = json.files.find((f) => f.path.endsWith("current"));
  assert.equal(file.logLike, true);
  assert.equal(file.overThreshold, true);
});

test("watch --dir: counted writes plus exposure over budget is REVIEW", async () => {
  // One ambiguous growth event (4.5 MB log grows 100 B) plus a 4.5 MB
  // file created in the same window, budget 5 MB. Exposure alone is
  // under budget; the combined figure is not, so this must not PASS.
  const dir = mkdtempSync(join(tmpdir(), "wb-combined-e2e-"));
  const log = join(dir, "task.log");
  writeFileSync(log, Buffer.alloc(Math.round(4.5 * 1024 * 1024) - 100, "x"));
  const code = `
    const fs = require("node:fs");
    setTimeout(() => {
      fs.writeFileSync(process.argv[1], Buffer.alloc(Math.round(4.5 * 1024 * 1024), "y"));
      fs.appendFileSync(process.argv[2], "z".repeat(100));
    }, 400);
  `;
  const child = spawn(
    process.execPath,
    ["-e", code, join(dir, "artefact.bin"), log],
    { stdio: "ignore" },
  );
  try {
    const { status, json } = runCliJson([
      "watch",
      "--dir",
      dir,
      "--seconds",
      "1.5",
      "--interval-ms",
      "25",
      "--budget-mb",
      "5",
    ]);
    assert.equal(json.verdict, "REVIEW", JSON.stringify(json));
    assert.equal(status, 1);
    assert.ok(
      json.combinedCountedPlusExposureBytes > 5 * 1024 * 1024,
      JSON.stringify(json),
    );
    assert.match(json.reason, /combined/);
    assert.doesNotMatch(json.reason, /worst-case|upper bound/i);
  } finally {
    child.kill();
  }
});

test("scan: symlink chain and rotated names are REVIEW", () => {
  const outside = mkdtempSync(join(tmpdir(), "wb-chain-e2e-out-"));
  const dir = mkdtempSync(join(tmpdir(), "wb-chain-e2e-"));
  writeFileSync(join(outside, "real.log"), Buffer.alloc(2 * 1024 * 1024, "x"));
  symlinkSync(join(outside, "real.log"), join(dir, "link2"));
  symlinkSync(join(dir, "link2"), join(dir, "current"));
  writeFileSync(join(dir, "a.log.1"), Buffer.alloc(2 * 1024 * 1024, "x"));
  const { status, json } = runCliJson(["scan", dir, "--threshold-mb", "0.01"]);
  assert.equal(json.verdict, "REVIEW", JSON.stringify(json));
  assert.equal(status, 1);
  const chain = json.files.find((f) => f.path.endsWith("current"));
  assert.equal(chain.logLike, true);
  const rotated = json.files.find((f) => f.path.endsWith("a.log.1"));
  assert.equal(rotated.logLike, true);
});
