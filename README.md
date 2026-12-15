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
(default 10) is a REVIEW. File symlinks are followed, so a large
log behind a symlink is inventoried, not invisible; log-likeness is
judged by the link name and the target name, so an extensionless
link such as `current` pointing at a large `real.log` still counts
as a log.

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

Polls size/mtime/inode (default every 50 ms) and estimates a
**lower bound** of bytes written, plus the amplification ratio:
bytes written per net byte of growth. An append-only log sits near
1x. A truncate-rewrite log is orders of magnitude higher. Polling
has a real blind spot, stated plainly: a fast truncate-rewrite can
finish between polls (even at 50 ms) so the truncation dip is never
seen and only an mtime change remains. That is why a detected
same-size rewrite is never a PASS (see Verdicts below). The growing
variant is harder: the #1641 log was rewritten in full while growing
by a few bytes, so between polls it simply looks like a file that
grew slightly, and stat data cannot distinguish that from a legit
append. Growth of a file that already has bytes is therefore tracked
as ambiguous, with the file size at each such event as exposure; when
cumulative exposure exceeds the budget the verdict is REVIEW, never a
clean PASS (see Verdicts below).
`--assume-rewrite-on-mtime` additionally counts same-size mtime
changes and ambiguous growth events as full rewrites; it is opt-in
because a one-byte in-place edit and a legit append look identical in
stat data and would overcount. File symlinks are followed and their
targets counted, so a log reached through a symlink is measured, not
skipped.

## Verdicts and exit codes

| Verdict | Meaning | Exit |
| --- | --- | --- |
| PASS | Inside budget, or no rewrite events, or no log over threshold | 0 |
| OVER | Measured/estimated writes exceed `--budget-mb` | 1 |
| REVIEW | Rewrite events (including same-size rewrites whose bytes were not counted, budget or not, and ambiguous growth whose worst-case exposure exceeds the budget), logical writes far beyond `write_bytes`, unfollowed symlinks, incomplete measurement, or a log over threshold | 1 |
| UNKNOWN | Could not measure (dead pid, permission, unsupported platform, missing dir) | 2 |
| usage error | Bad flags | 64 |

Every command accepts `--json`. The JSON carries the same verdict,
the numbers behind it, and the limits list.

A budget verdict is REVIEW, not PASS, when logical writes (`wchar`)
exceed the budget but `write_bytes` does not: those bytes may be
buffered, on tmpfs, or not disk writes at all, and a clean PASS would
be a claim this tool cannot back. The same rule applies with no
budget when logical writes materially exceed `write_bytes` (over
1 MB more and more than double): the verdict is REVIEW naming both
numbers, never a bare "wrote 0 B" PASS while megabytes went
somewhere the storage counter cannot see. A process that exits
mid-window is likewise REVIEW unless already OVER.

Directory watch has the matching rule. When same-size rewrites are
detected but their bytes were not counted (no
`--assume-rewrite-on-mtime`), the verdict is REVIEW, never PASS,
whether or not a budget is set and however small the counted
estimate is. Each such event could be anything from a one-byte edit
to a full rewrite of the file, so no byte count is claimed for it;
the output names the event count and the total file size at those
events (exposure, not a byte count). Re-run with
`--assume-rewrite-on-mtime` to count each as a full rewrite, or use
process watch for exact bytes.

Ambiguous growth has the matching rule. When a file that already has
bytes grows, only the growth is counted, but the file size at that
event is tracked as exposure: if the growth was really a full
truncate-rewrite that also grew (the #1641 shape), the file size is
what was written, and stat data cannot distinguish that from an
append. When cumulative exposure exceeds `--budget-mb`, the verdict
is REVIEW, never PASS, however small the counted estimate is; the
output names the event count, the counted growth, and the exposure.
With no budget, the threshold is a 10 MB materiality default (the
same scale as the default scan threshold); under the threshold the
PASS is qualified with the exposure it cannot rule out, and the JSON
always carries `ambiguousGrowthEvents`, `ambiguousGrowthBytes` and
`ambiguousGrowthExposureBytes`. The trade-off is real and stated, not
hidden: a legit append to a large log under a small budget also
REVIEWs, because the tool cannot prove it was an append. Appends to
small files PASS normally (their exposure is small), and a generous
budget PASSes with the exposure named. Re-run with
`--assume-rewrite-on-mtime` to count each ambiguous growth event at
full file size instead (OVER when that exceeds the budget; it
overcounts legit appends), or use process watch for exact bytes.
Exposure is an upper bound, not a byte count, and can overstate when
polls catch a rewrite mid-flight.

File symlinks are followed and their targets counted in both watch
and scan (once per inode, so a file plus a link to it is not double
counted). Directory symlinks are not followed (cycle risk) and
broken links cannot be counted; either one is reported in the
output and makes the verdict REVIEW, never a silent PASS.

## GitHub Action

Gate CI jobs that run agents. Scan mode inventories rewrite-risk
logs; watch-dir mode measures a directory for a window and fails on
budget, rewrite events, or ambiguous-growth exposure over the budget.
Pin a released tag (the examples use `v0.1.0`).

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
  writes never do. Short windows can undercount; the REVIEW rules
  above exist for exactly this, with or without a budget.
- Directory estimates are a lower bound from polling. A fast
  truncate-rewrite can finish between polls, even at the default
  50 ms, leaving only an mtime change; those detected-but-uncounted
  rewrites are REVIEW, never PASS. A rewrite that also grows leaves
  only a small size increase, indistinguishable from an append by
  stat data; that ambiguous growth is REVIEW once its worst-case
  exposure (file size per growth event, summed) exceeds the budget,
  or 10 MB with no budget, which also REVIEWs legit appends to large
  logs under small budgets. Use a small `--interval-ms` and process
  watch for exact bytes.
- File symlinks are followed and counted, and scan judges
  log-likeness by link name and target name. Directory symlinks are
  not followed and broken links cannot be counted; both degrade the
  verdict to REVIEW with the count in the output.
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
