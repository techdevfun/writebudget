#!/usr/bin/env node
/**
 * writebudget CLI: a write budget for coding agents.
 *
 *   writebudget watch --pid N [--seconds 10] [--budget-mb 500]
 *   writebudget watch --match agy [--seconds 10] [--budget-mb 500]
 *   writebudget watch --dir ~/.gemini [--seconds 10] [--budget-mb 100]
 *   writebudget scan [dir...] [--threshold-mb 10]
 *
 * Exit codes: 0 PASS, 1 OVER or REVIEW, 2 UNKNOWN (could not measure),
 * 64 usage error. --json on every command.
 */
import {
  VERSION,
  exitCodeFor,
  formatBytes,
  findPidsByMatch,
  watchProcesses,
  watchDir,
  scanDirs,
  defaultScanDirs,
  type Verdict,
} from "./core.js";

const USAGE = `writebudget ${VERSION} - a write budget for coding agents

Agents meter tokens. Nobody meters disk writes. writebudget measures
what an agent process actually writes, detects logs that are rewritten
instead of appended, and gates both against a budget you set.

Usage:
  writebudget watch --pid <pid> [--seconds N] [--interval-ms N] [--budget-mb N]
  writebudget watch --match <cmdline substring> [--seconds N] [--budget-mb N]
  writebudget watch --dir <dir> [--seconds N] [--interval-ms N] [--budget-mb N]
                                [--assume-rewrite-on-mtime]
  writebudget scan [dir...] [--threshold-mb N] [--top N]
  writebudget --help | --version

Defaults: watch --seconds 10; process --interval-ms 500; dir
--interval-ms 50 (a fast truncate-rewrite can still finish between
polls; detected same-size rewrites are REVIEW, never PASS, and growth
of an existing file is ambiguous - append vs rewrite-plus-growth -
so counted writes plus exposure over the budget, or over 10 MB with
no budget, is also REVIEW); scan with no dir checks ~/.gemini, ~/.claude, ~/.codex,
~/.cursor (those present), --threshold-mb 10, --top 20.

Verdicts: PASS inside budget / no rewrite events / no log over
threshold. OVER budget exceeded. REVIEW rewrite events (including
same-size rewrites whose bytes were not counted, budget or not, and
ambiguous growth whose counted writes plus exposure exceed the budget),
logical writes far beyond write_bytes, unfollowed symlinks,
incomplete measurement, or a log over threshold. UNKNOWN could not
measure (never a silent PASS).

Exit codes: 0 PASS, 1 OVER or REVIEW, 2 UNKNOWN, 64 usage error.
Add --json to any command for machine-readable output.

Limits, stated plainly: process measurement is Linux /proc only and
write_bytes is not NAND writes (SSD wear is an inference). Directory
estimates are a lower bound from polling. Scan GB/hour is hypothetical.
`;

class UsageError extends Error {}

interface Flags {
  positional: string[];
  values: Map<string, string>;
  switches: Set<string>;
}

function parseFlags(
  args: string[],
  valueFlags: Set<string>,
  switchFlags: Set<string>,
): Flags {
  const positional: string[] = [];
  const values = new Map<string, string>();
  const switches = new Set<string>();
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--json") {
      switches.add("json");
    } else if (switchFlags.has(arg)) {
      switches.add(arg.slice(2));
    } else if (valueFlags.has(arg)) {
      const next = args[i + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new UsageError(`${arg} needs a value`);
      }
      values.set(arg.slice(2), next);
      i += 1;
    } else if (arg.startsWith("--")) {
      throw new UsageError(`unknown flag: ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  return { positional, values, switches };
}

function numberFlag(
  flags: Flags,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = flags.values.get(name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new UsageError(
      `--${name} must be a number between ${min} and ${max}, got: ${raw}`,
    );
  }
  return value;
}

function optionalNumberFlag(
  flags: Flags,
  name: string,
  min: number,
  max: number,
): number | undefined {
  if (!flags.values.has(name)) return undefined;
  return numberFlag(flags, name, 0, min, max);
}

function printVerdict(
  verdict: Verdict,
  reason: string,
  limits: string[],
): void {
  console.log("");
  console.log(`verdict: ${verdict} - ${reason}`);
  for (const limit of limits) console.log(`limit: ${limit}`);
}

async function runWatch(args: string[]): Promise<number> {
  const flags = parseFlags(
    args,
    new Set([
      "--pid",
      "--match",
      "--dir",
      "--seconds",
      "--interval-ms",
      "--budget-mb",
    ]),
    new Set(["--assume-rewrite-on-mtime"]),
  );
  if (flags.positional.length > 0) {
    throw new UsageError(
      `watch takes no positional arguments, got: ${flags.positional.join(" ")}`,
    );
  }
  const modes = ["pid", "match", "dir"].filter((m) => flags.values.has(m));
  if (modes.length !== 1) {
    throw new UsageError("watch needs exactly one of --pid, --match or --dir");
  }
  const seconds = numberFlag(flags, "seconds", 10, 0.1, 86400);
  const budgetMb = optionalNumberFlag(flags, "budget-mb", 0, 1e9);
  const json = flags.switches.has("json");

  if (flags.values.has("dir")) {
    const dir = flags.values.get("dir") ?? "";
    const intervalMs = numberFlag(flags, "interval-ms", 50, 5, 60000);
    const result = await watchDir(dir, {
      seconds,
      intervalMs,
      budgetMb,
      assumeRewriteOnMtime: flags.switches.has("assume-rewrite-on-mtime"),
    });
    if (json) {
      console.log(
        JSON.stringify(
          {
            tool: "writebudget",
            version: VERSION,
            command: "watch-dir",
            ...result,
          },
          null,
          2,
        ),
      );
    } else {
      console.log(
        `writebudget watch --dir ${dir} for ${seconds}s (poll every ${intervalMs} ms)`,
      );
      console.log(
        `files tracked: ${result.filesTracked} (${result.polls} polls)`,
      );
      console.log(
        `estimated written (lower bound): ${formatBytes(result.estimatedWrittenBytes)}`,
      );
      console.log(`net growth: ${formatBytes(result.netGrowthBytes)}`);
      console.log(
        `amplification: ${result.amplification.toFixed(1)}x written per net byte`,
      );
      console.log(
        `events: truncations ${result.truncations}, replacements ${result.replacements}, same-size rewrites ${result.sameSizeRewrites}, ambiguous growth ${result.ambiguousGrowthEvents}`,
      );
      if (result.ambiguousGrowthEvents > 0) {
        console.log(
          `ambiguous growth: ${result.ambiguousGrowthEvents} event(s), counted growth ` +
            `${formatBytes(result.ambiguousGrowthBytes)}, exposure ` +
            `${formatBytes(result.ambiguousGrowthExposureBytes)} if each growth was one full rewrite per observed poll transition, combined counted plus exposure ${formatBytes(result.combinedCountedPlusExposureBytes)} ` +
            `(counted: ${flags.switches.has("assume-rewrite-on-mtime") ? "full file size per event" : "growth only"})`,
        );
      }
      if (result.uncountedSameSizeRewrites > 0) {
        console.log(
          `uncounted same-size rewrites: ${result.uncountedSameSizeRewrites} ` +
            `(files totalling ${formatBytes(result.uncountedSameSizeFileBytes)} at those events; bytes not counted)`,
        );
      }
      if (result.symlinksFollowed > 0 || result.symlinksSkipped > 0) {
        console.log(
          `symlinks: ${result.symlinksFollowed} file symlink(s) followed and counted, ${result.symlinksSkipped} not followed (directory or broken)`,
        );
      }
      if (result.budgetBytes !== null)
        console.log(`budget: ${formatBytes(result.budgetBytes)}`);
      for (const hot of result.hotFiles) {
        console.log(
          `  hot: ${hot.path} (at least ${formatBytes(hot.estimatedWrittenBytes)} written)`,
        );
      }
      printVerdict(result.verdict, result.reason, result.limits);
    }
    return exitCodeFor(result.verdict);
  }

  const intervalMs = numberFlag(flags, "interval-ms", 500, 50, 60000);
  let pids: number[];
  const pidRaw = flags.values.get("pid");
  if (pidRaw !== undefined) {
    const pid = Number(pidRaw);
    if (!Number.isInteger(pid) || pid <= 0) {
      throw new UsageError(`--pid must be a positive integer, got: ${pidRaw}`);
    }
    pids = [pid];
  } else {
    const pattern = flags.values.get("match") ?? "";
    if (pattern.length === 0)
      throw new UsageError("--match needs a non-empty pattern");
    pids = findPidsByMatch(pattern);
    if (pids.length === 0) {
      const reason = `no running process has "${pattern}" in its command line`;
      if (json) {
        console.log(
          JSON.stringify(
            {
              tool: "writebudget",
              version: VERSION,
              command: "watch-process",
              verdict: "UNKNOWN",
              reason,
              processes: [],
            },
            null,
            2,
          ),
        );
      } else {
        console.log(`writebudget watch --match ${pattern}`);
        printVerdict("UNKNOWN", reason, []);
      }
      return 2;
    }
  }
  const result = await watchProcesses(pids, { seconds, intervalMs, budgetMb });
  if (json) {
    console.log(
      JSON.stringify(
        {
          tool: "writebudget",
          version: VERSION,
          command: "watch-process",
          ...result,
        },
        null,
        2,
      ),
    );
  } else {
    console.log(
      `writebudget watch ${pids.map((p) => `pid ${p}`).join(", ")} for ${seconds}s`,
    );
    for (const proc of result.processes) {
      console.log(
        `  pid ${proc.pid}: wrote ${formatBytes(proc.writtenBytes)} ` +
          `(logical ${formatBytes(proc.logicalWriteBytes)}, cancelled ${formatBytes(proc.cancelledWriteBytes)}, ${proc.samples} samples${proc.exitedEarly ? ", exited early" : ""})`,
      );
      if (proc.cmdline) console.log(`    cmd: ${proc.cmdline.slice(0, 120)}`);
    }
    console.log(
      `total written: ${formatBytes(result.totalWrittenBytes)} in ${result.observedSeconds.toFixed(1)}s`,
    );
    console.log(
      `rate: ${formatBytes(result.writeRateBytesPerSecond)}/s (about ${result.projectedGbPerHour.toFixed(2)} GB/hour if sustained)`,
    );
    if (result.budgetBytes !== null)
      console.log(`budget: ${formatBytes(result.budgetBytes)}`);
    printVerdict(result.verdict, result.reason, result.limits);
  }
  return exitCodeFor(result.verdict);
}

function runScan(args: string[]): number {
  const flags = parseFlags(
    args,
    new Set(["--threshold-mb", "--top"]),
    new Set(),
  );
  const thresholdMb = numberFlag(flags, "threshold-mb", 10, 0, 1e9);
  const top = Math.floor(numberFlag(flags, "top", 20, 1, 1000));
  const explicit = flags.positional.length > 0;
  const dirs = explicit ? flags.positional : defaultScanDirs();
  const result = scanDirs(dirs, { thresholdMb, top, explicit });
  if (flags.switches.has("json")) {
    console.log(
      JSON.stringify(
        { tool: "writebudget", version: VERSION, command: "scan", ...result },
        null,
        2,
      ),
    );
  } else {
    console.log(
      `writebudget scan (threshold ${formatBytes(result.thresholdBytes)}, ${result.filesSeen} files seen)`,
    );
    if (result.symlinksFollowed > 0 || result.symlinksSkipped > 0) {
      console.log(
        `symlinks: ${result.symlinksFollowed} file symlink(s) followed and counted, ${result.symlinksSkipped} not followed (directory or broken)`,
      );
    }
    for (const dir of result.dirsScanned) console.log(`  scanned: ${dir}`);
    for (const dir of result.dirsSkipped)
      console.log(`  skipped (not present): ${dir}`);
    if (result.files.length === 0) {
      console.log("  no large files found");
    }
    for (const file of result.files) {
      const flag = file.overThreshold
        ? "REVIEW"
        : file.logLike
          ? "log"
          : "file";
      console.log(
        `  [${flag}] ${formatBytes(file.sizeBytes)}  ${file.path}` +
          (file.logLike
            ? `  (about ${file.hypotheticalGbPerHour.toFixed(1)} GB/hour if rewritten once per second, hypothetical)`
            : ""),
      );
    }
    printVerdict(result.verdict, result.reason, result.limits);
  }
  return exitCodeFor(result.verdict);
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const command = args[0];
  if (
    command === undefined ||
    command === "--help" ||
    command === "-h" ||
    command === "help"
  ) {
    console.log(USAGE);
    return command === undefined ? 64 : 0;
  }
  if (command === "--version" || command === "-v") {
    console.log(VERSION);
    return 0;
  }
  if (command === "watch") return runWatch(args.slice(1));
  if (command === "scan") return runScan(args.slice(1));
  throw new UsageError(`unknown command: ${command} (try --help)`);
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err: unknown) => {
    if (err instanceof UsageError) {
      console.error(`usage error: ${err.message}`);
      console.error("try: writebudget --help");
      process.exitCode = 64;
    } else {
      console.error(
        `error: ${err instanceof Error ? err.message : String(err)}`,
      );
      process.exitCode = 2;
    }
  });
