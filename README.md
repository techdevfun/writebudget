# writebudget

A write budget for coding agents. Agents meter tokens and latency;
nobody meters disk writes. writebudget measures what an agent process
actually writes, detects logs that are rewritten instead of appended,
and gates both against a budget you set, with CI exit codes.

![writebudget demo](demo/writebudget-demo.gif)

Demo is a real capture against the synthetic simulators in
`examples/` (labelled synthetic; they mimic the file pattern below,
they are not any real agent). Transcript: `demo/transcript.txt`,
capture script: `scripts/capture-demo.sh`.

## Why

In November 2026, [google-antigravity/antigravity-cli issue
#1641](https://github.com/google-antigravity/antigravity-cli/issues/1641)
documented a background task log of 25 MB being truncated and
rewritten in full about once per second instead of appended: 287 GB
written in about 3.5 hours for one log file. Reproductions in
December 2026 showed the same behaviour still present, with
`/proc/<pid>/io` `write_bytes` rising at roughly log-size per second
while the log grew by a few bytes.

The failure is invisible to the usual tools. Overwriting the same file
consumes no new space, so `df`, `du` and `ncdu` show nothing. Token
dashboards chart tokens, not writes. `iotop` and `pidstat` show raw
counters (and `iotop` needs root) with no budget and no verdict.
writebudget is the missing meter: agent-aware, budget-first, honest
about what it cannot prove.

## Install (from source)

Requires Node 20+. Zero runtime dependencies.

    git clone https://github.com/techdevfun/writebudget.git
    cd writebudget
    npm ci
    npm run build
    node dist/cli.js --help

## Usage

### Scan agent log folders for rewrite risk

    node dist/cli.js scan

With no directory, scan checks `~/.gemini`, `~/.claude`, `~/.codex`
and `~/.cursor` (those that exist). It lists the largest log-like
files and what each would cost **if** rewritten once per second. That
GB/hour figure is a labelled hypothetical: scan does not prove any
file is being rewritten. A log-like file over `--threshold-mb`
(default 10) is a REVIEW.

    node dist/cli.js scan ~/.gemini --threshold-mb 5 --json

### Watch a live agent process (Linux)

    node dist/cli.js watch --match agy --seconds 30 --budget-mb 500
    node dist/cli.js watch --pid 12345 --seconds 60 --budget-mb 1000

Samples `/proc/<pid>/io` (`write_bytes`, `cancelled_write_bytes`,
`wchar`) over the window: total written, rate, projected GB/hour if
sustained, verdict against your budget. Your own processes need no
root. Other users' processes, a dead pid, or a non-Linux platform
report UNKNOWN, never invented numbers.

### Watch a log directory for rewrite amplification

    node dist/cli.js watch --dir ~/.gemini --seconds 10 --budget-mb 100

Polls size/mtime/inode (default every 50 ms, fast enough to catch
truncation dips) and estimates a **lower bound** of bytes written,
plus the amplification ratio: bytes written per net byte of growth.
An append-only log sits near 1x. A truncate-rewrite log is orders of
magnitude higher. `--assume-rewrite-on-mtime` additionally counts
same-size mtime changes as full rewrites; it is opt-in because a
one-byte in-place edit looks identical in stat data and would
overcount.

## Verdicts and exit codes

| Verdict | Meaning | Exit |
| --- | --- | --- |
| PASS | Inside budget, or no rewrite events, or no log over threshold | 0 |
| OVER | Measured/estimated writes exceed `--budget-mb` | 1 |
| REVIEW | Rewrite events without a budget, incomplete measurement, or a log over threshold | 1 |
| UNKNOWN | Could not measure (dead pid, permission, unsupported platform, missing dir) | 2 |
| usage error | Bad flags | 64 |

Every command accepts `--json`. The JSON carries the same verdict,
the numbers behind it, and the limits list.

A budget verdict is REVIEW, not PASS, when logical writes (`wchar`)
exceed the budget but `write_bytes` does not: those bytes may be
buffered, on tmpfs, or not disk writes at all, and a clean PASS would
be a claim this tool cannot back. A process that exits mid-window is
likewise REVIEW unless already OVER.

## GitHub Action

Gate CI jobs that run agents. Scan mode inventories rewrite-risk
logs; watch-dir mode measures a directory for a window and fails on
budget or rewrite events.

    - uses: techdevfun/writebudget@v0.1.0
      with:
        mode: scan
        path: .agent-logs
        threshold-mb: "10"

    - uses: techdevfun/writebudget@v0.1.0
      with:
        mode: watch-dir
        path: .agent-logs
        seconds: "30"
        budget-mb: "100"

## Honest limits

- Process measurement is Linux only (`/proc/<pid>/io`). Directory
  watch and scan are portable. On macOS/Windows, process watch says
  so and returns UNKNOWN.
- `write_bytes` counts bytes sent to the storage layer, not NAND
  writes. Page cache, filesystem compression, copy-on-write and
  cancelled writes sit between the two. SSD wear is an inference from
  sustained write volume, not a measurement this tool makes.
- Buffered writes reach `write_bytes` only at writeback, and tmpfs
  writes never do. Short windows can undercount; the REVIEW rule
  above exists for exactly this.
- Directory estimates are a lower bound from polling. A truncation
  dip missed between polls undercounts. Use a small `--interval-ms`
  and process watch for exact bytes.
- Scan GB/hour is hypothetical. It ranks risk; `watch` measures.
- Only watched pids are measured. Children spawned later are included
  only if `--match` catches them at start.
- writebudget measures and gates. It does not fix the agent, kill
  processes, or cap writes at the kernel level.

## Where rivals beat us

- `iotop`/`atop` show every process on the machine at once;
  writebudget watches the pids and directories you point it at.
- `bpftrace`/`blktrace` see true block-layer traffic including kernel
  and filesystem amplification; our process number is `write_bytes`
  and our directory number is a lower-bound estimate.
- `pidstat` plus `sar` give hardened sampling and history;
  writebudget 0.1.0 has no daemon, no history, no alerting.
- Token dashboards cover dozens of agents' cost semantics;
  writebudget deliberately does not meter tokens at all.

## Roadmap

- macOS process measurement via `proc_pid_rusage` disk counters, if
  they prove reliable enough to keep the honesty rules.
- Child-process tree following for `--pid`.
- Baseline file: approve known log sizes, flag growth beyond them.
- Marketplace listing for the Action.

## Development

    npm ci
    npm test        # unit + real e2e (simulators, /proc writer)
    npm run lint
    node scripts/preflight.js

## License

MIT. See [LICENSE](LICENSE).
