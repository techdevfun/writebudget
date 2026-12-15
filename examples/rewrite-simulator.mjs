#!/usr/bin/env node
/**
 * Synthetic truncate-rewrite simulator. Provenance: written for this
 * repo to mimic the mechanism in google-antigravity/antigravity-cli
 * issue #1641 (a task log truncated and rewritten in full about once
 * per second instead of appended). It is not Antigravity and proves
 * nothing about any real agent; it only produces the file pattern.
 *
 * Usage: node examples/rewrite-simulator.mjs <dir> [seconds] [sizeMb]
 * The log grows by a few bytes per tick but is rewritten in full,
 * in chunks, so a polling watcher can observe the truncation dip.
 */
import { mkdirSync, openSync, writeSync, closeSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv[2] ?? ".";
const seconds = Number(process.argv[3] ?? 8);
const sizeMb = Number(process.argv[4] ?? 2);
mkdirSync(dir, { recursive: true });
const logPath = join(dir, "task-107.log");
const line = "synthetic task output line, repeated to fill the log buffer\n";
let buffer = line.repeat(Math.ceil((sizeMb * 1024 * 1024) / line.length));
const startedAt = Date.now();
let tick = 0;

function rewriteOnce() {
  tick += 1;
  buffer += `tick ${tick} new output\n`;
  const fd = openSync(logPath, "w"); // truncate, like O_TRUNC
  const chunk = 256 * 1024;
  for (let offset = 0; offset < buffer.length; offset += chunk) {
    writeSync(fd, buffer.slice(offset, offset + chunk));
    // Brief pause between chunks so pollers can see the dip; a real
    // rewrite may be faster, which is why directory estimates are a
    // labelled lower bound.
    const until = Date.now() + 4;
    while (Date.now() < until) {
      // busy wait a few ms
    }
  }
  closeSync(fd);
}

rewriteOnce();
const timer = setInterval(() => {
  if ((Date.now() - startedAt) / 1000 >= seconds) {
    clearInterval(timer);
    console.log(`rewrite-simulator done: ${tick} full rewrites of ${logPath}`);
    return;
  }
  rewriteOnce();
}, 500);
console.log(
  `rewrite-simulator pid ${process.pid} rewriting ${logPath} every 500 ms`,
);
