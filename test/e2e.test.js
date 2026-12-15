import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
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
    const { status, json } = runCliJson([
      "watch",
      "--dir",
      dir,
      "--seconds",
      "2",
      "--interval-ms",
      "25",
    ]);
    assert.equal(json.verdict, "PASS", JSON.stringify(json));
    assert.equal(status, 0);
    assert.equal(json.truncations, 0);
    assert.ok(json.amplification < 2, `amplification=${json.amplification}`);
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
