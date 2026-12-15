# Contributing

Thanks for looking. This is a small, zero-dependency tool; keep it that
way unless there is a strong reason.

## Develop

    npm ci
    npm test
    npm run lint
    node scripts/preflight.js

Tests include real end-to-end runs: a synthetic truncate-rewrite
simulator, an append simulator, and a writer process measured through
/proc. If you change measurement logic, add a test that would fail on
the old behaviour, especially around false PASS paths: anything that
cannot be measured must stay UNKNOWN or REVIEW, never PASS.

## Reporting a false PASS or false OVER

Open an issue with the exact command, the --json output, your OS and
filesystem, and what you expected. Those reports are the most valuable
kind for this tool.
