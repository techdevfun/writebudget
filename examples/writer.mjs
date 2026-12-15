#!/usr/bin/env node
/**
 * Synthetic writer for process-watch demos/tests: writes a file in
 * 1 MB chunks, fsyncing each chunk so the bytes reach the storage
 * layer inside the watch window (buffered writes only appear in
 * /proc/<pid>/io write_bytes at writeback, and tmpfs writes never
 * do). Then it idles so a watcher can sample while it is alive.
 * Provenance: written for this repo as a demo/test fixture.
 *
 * Usage: node examples/writer.mjs <file> [totalMb] [idleSeconds]
 */
import { openSync, writeSync, fsyncSync, closeSync } from "node:fs";

const file = process.argv[2] ?? "writer-output.bin";
const totalMb = Number(process.argv[3] ?? 30);
const idleSeconds = Number(process.argv[4] ?? 6);
const chunk = Buffer.alloc(1024 * 1024, "w");
const fd = openSync(file, "a");
console.log(`writer pid ${process.pid} writing ${totalMb} MB to ${file}`);
let written = 0;
const timer = setInterval(() => {
  writeSync(fd, chunk);
  fsyncSync(fd);
  written += 1;
  if (written >= totalMb) {
    clearInterval(timer);
    closeSync(fd);
    console.log(`writer done writing, idling ${idleSeconds}s`);
    setTimeout(() => console.log("writer exit"), idleSeconds * 1000);
  }
}, 100);
