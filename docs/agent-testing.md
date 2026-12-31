# Choosing a time test for a coding agent

Which decision does the agent have to make? The comparison below covers documented workflows. It is not a speed ranking.

| Question | Existing approach | Day365 workflow |
| --- | --- | --- |
| Does this function handle expiry? | [Freezegun](https://github.com/spulec/freezegun#manual-ticks) advances a Python clock. [Sinon fake timers](https://github.com/sinonjs/fake-timers#clockticktime--await-clocktickasynctime) advance JavaScript timers. | Use a function test for a small unit. For a live API, log in once with `run_steps` and sample a field with `watch_field`. |
| Does the page recover when a laptop wakes up? | [Playwright Clock](https://playwright.dev/docs/clock) can jump browser time or run through timers. | Keep the browser test. Use `run_matrix` separately to test the Node or Python server through offset changes. |
| Did the fix introduce a new failure? | [Vitest](https://vitest.dev/guide/snapshot.html) and [Jest](https://jestjs.io/docs/snapshot-testing) compare a value with a reviewed snapshot. | Compare two Day365 reports. Keep the date of the first failure, ignore elapsed test runtime and count known failures separately. |

## A review an agent can repeat

1. Save a full reference report with a fixed start, zone, scenario and test database. Keep it private if it contains application data.
2. Run the same checks against the change. Compare reports locally with `day365 diff`. A failure moving from day 90 to day 30 deserves attention even if its message is unchanged.
3. Investigate `added`, `earlier` and `escalated` first. A later failure is still a failure. Review the current report before accepting a new reference.
4. If coverage changes, restore the original settings before claiming a finding disappeared. A changed scenario file at the same path or changed test data can still invalidate a comparison.

## What to measure

Count tool calls and JSON bytes separately from HTTP requests. Compare the same number of simulated samples against the same application state. Include time spent starting the app when measuring end-to-end speed. Check that the workflow still catches missing fields and that a healthy app stays clean.

## Hand off a journey between zones

Run a bounded number of new zones per invocation. Use the same trusted
app revision, journey, command, runtime, disposable fixtures and explicit
launch settings in each worktree. Only completed zone reports transfer.
No process, cookie jar or database is restored.

```sh
npx day365 journey account.json --max-zones 1 -- node server.js > part.json
# Continue only if the previous exit status was 3.
npx day365 journey account.json --resume part.json -- node server.js > final.json
```

With MCP, pass `max_zones` to `run_journey`. Save the **structuredContent**
object unchanged when `code` is `CHECKPOINT`. Pass its file path in
`resume`, relative to the app folder. To limit the next batch too, pass
`max_zones` again. The default runs all remaining zones.

A partial result has `ok: false`, CLI exit 3 and `pendingZones`.
The last batch includes `resumedZones` and all prior failures. Exit 0 means
all zones passed, 1 means checks failed and 2 means invalid input or setup.
Use separate files so shell redirection cannot truncate the input.

The checksum catches accidental edits. It cannot authenticate evidence or
verify app contents, environment variables inherited by the process, or
external state. Keep files private and use only trusted checkpoints up to
1 MiB. A changed input fingerprint, malformed data or broken checksum stops
the run before launch. A crash during a batch can require repeating that
batch. Only use disposable data and authorized writes. To verify a fix
rerun every zone from scratch. Comparison rejects partial and resumed reports.
