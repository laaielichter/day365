# Reduce a failing HTTP journey

Use only a trusted synthetic app with disposable state. The reducer repeatedly
launches it, omits requests and changes request bodies. Review all possible
writes first. A local database outside the app copy can persist between trials.
Use one zone and an app that listens on PORT. Do not include secrets.

```sh
node bin/day365.mjs journey test.json --plan
node bin/day365.mjs reduce test.json -- node app.js > reduction.json
node bin/day365.mjs replay test.json reduction.json --plan
node bin/day365.mjs replay test.json reduction.json -- node app.js
```

With MCP, pass the same journey and command to `reduce_journey`. Keep the
returned `recipe` alongside the original file. Pass both `journey` and
`recipe` to `plan_journey`, then to `run_journey` with the command.
The recipe uses one-based step indices, zero-based body key omissions and
optional replacement minutes. A `through` index combines fixed jumps up to
and including that step. Requests omitted between the jumps do not run.
The combined jump must reproduce the same failure on its own. Preserve JSON key order. The source digest
checks for accidental input drift. Treat the recipe itself as trusted input.

A successful reduction means the same final request failed with the same
status, error and pointer on a fresh replay. A replay of that bug exits 1.
After a fix, repeat the original full journey as well. A matching symptom
can have a different root cause.

The search drops the unexecuted suffix, tries single deletions, removes
top-level body keys and bisects integer m/h/d/w jumps to minute resolution.
It is greedy and budgeted. Intermittent failures can hide shorter examples.
Default 16 launches, configurable via MCP from 2 to 32. The two-minute
deadline and MCP cancellation during the initial call are checked between
steps. A running request or jump can finish first. After handoff use
`wait` to collect the task. Closing the server cancels further trials.

`NO_FAILURE`, `NOT_HTTP_FAILURE`, `PAIRED_CHECK` and `NOT_REPEATABLE`
return no recipe. A paired check means removing the suffix would invalidate
the test. Keep both observations and reduce manually.
