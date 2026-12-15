#!/usr/bin/env bash
# Capture a real transcript from live CLI runs against the synthetic
# simulators in examples/. Never hand-edit the output; the only
# transform is stripping this machine's absolute repo path so the
# transcript shows the relative commands a user would type.
set -u
cd "$(dirname "$0")/.."
npm run build >/dev/null
out="demo/transcript.txt"
tmp="demo-tmp"
rm -rf "$tmp"
mkdir -p "$tmp/rewrite" "$tmp/append"
: > "$out"
run() {
  # Quote each argument the way a user must type it, so every command
  # shown in the transcript runs as printed (a --match pattern with a
  # space needs its quotes).
  printf '$ node dist/cli.js' >> "$out"
  for arg in "$@"; do
    case "$arg" in
      *[!A-Za-z0-9_@%+=:,./-]*)
        printf ' "%s"' "$(printf '%s' "$arg" | sed 's/["$`\\]/\\&/g')" >> "$out"
        ;;
      *)
        printf ' %s' "$arg" >> "$out"
        ;;
    esac
  done
  printf '\n' >> "$out"
  node dist/cli.js "$@" >> "$out" 2>&1
  echo "exit: $?" >> "$out"
  echo "" >> "$out"
}
echo "# writebudget 0.1.0 - a write budget for coding agents" >> "$out"
echo "# fixtures are synthetic simulators (examples/), labelled as such" >> "$out"
echo "" >> "$out"
run scan examples/agent-logs --threshold-mb 0.01
node examples/rewrite-simulator.mjs "$tmp/rewrite" 9 2 >/dev/null 2>&1 &
sim_pid=$!
sleep 1
run watch --dir "$tmp/rewrite" --seconds 3 --interval-ms 25 --budget-mb 5
kill "$sim_pid" 2>/dev/null
node examples/append-simulator.mjs "$tmp/append" 9 2 >/dev/null 2>&1 &
sim_pid=$!
sleep 1
# Short append window: ambiguous-growth exposure stays under the
# 10 MB no-budget threshold, so the healthy append PASSes qualified.
run watch --dir "$tmp/append" --seconds 1.5 --interval-ms 25
kill "$sim_pid" 2>/dev/null
node examples/writer.mjs "$tmp/writer-output.bin" 30 8 >/dev/null 2>&1 &
writer_pid=$!
sleep 1
run watch --match "writer.mjs $tmp" --seconds 2 --interval-ms 200 --budget-mb 5
kill "$writer_pid" 2>/dev/null
rm -rf "$tmp"
sed -i "s|$PWD/||g" "$out"
wc -l "$out"
