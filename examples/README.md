# Examples

All fixtures here are synthetic, written for this repo. They mimic the
file pattern from google-antigravity/antigravity-cli issue #1641 (a
background task log truncated and rewritten in full instead of
appended); they are not any real agent and prove nothing about one.

- `rewrite-simulator.mjs <dir> [seconds] [sizeMb]` - truncate-rewrite
  a task log twice per second while it grows by a few bytes per tick.
- `append-simulator.mjs <dir> [seconds] [sizeMb]` - the healthy
  counterpart: append-only, amplification near 1.
- `writer.mjs <file> [totalMb] [idleSeconds]` - a process that writes
  real bytes, for `watch --pid` / `watch --match` demos.
- `agent-logs/` - a small scan fixture shaped like an agent log tree.
  The task log is about 64 KB so the repo stays light; scan it with a
  low threshold to see the REVIEW path:

      node dist/cli.js scan examples/agent-logs --threshold-mb 0.01

Try the pair that matters:

    mkdir -p /tmp/wb-demo
    node examples/rewrite-simulator.mjs /tmp/wb-demo 8 2 &
    node dist/cli.js watch --dir /tmp/wb-demo --seconds 4 --budget-mb 5
