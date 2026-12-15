#!/usr/bin/env node
/**
 * Synthetic append simulator: the healthy counterpart. The log only
 * ever grows by the new bytes, so amplification stays near 1.
 * Provenance: written for this repo as a demo/test fixture.
 *
 * Usage: node examples/append-simulator.mjs <dir> [seconds] [sizeMb]
 */
import { mkdirSync, appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv[2] ?? ".";
const seconds = Number(process.argv[3] ?? 8);
const sizeMb = Number(process.argv[4] ?? 2);
mkdirSync(dir, { recursive: true });
const logPath = join(dir, "task-107.log");
const line = "synthetic task output line, repeated to fill the log buffer\n";
writeFileSync(
  logPath,
  line.repeat(Math.ceil((sizeMb * 1024 * 1024) / line.length)),
);
const startedAt = Date.now();
let tick = 0;
const timer = setInterval(() => {
  if ((Date.now() - startedAt) / 1000 >= seconds) {
    clearInterval(timer);
    console.log(`append-simulator done: ${tick} appends to ${logPath}`);
    return;
  }
  tick += 1;
  appendFileSync(logPath, `tick ${tick} new output\n`);
}, 500);
console.log(
  `append-simulator pid ${process.pid} appending to ${logPath} every 500 ms`,
);
