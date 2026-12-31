# Did the app actually repeat the failed check?

Suppose an account ID changed at midnight. In the next run the first GET
returns 503. With no original ID to compare against, the midnight check can
no longer confirm a fix. The comparison records the new HTTP failure in
`added` and keeps the ID finding in `unverified`. An outage on another route
does not invalidate a successful ID check here.

Use `day365 diff before.json after.json`, MCP `compare_reports` or the
baseline option of `run_matrix`. Use trusted reports from disposable fixtures.
The comparison adds `matrixCoverage.before` and `matrixCoverage.after` for
matrices with check metadata. No extra tool call is needed.

| Property | Meaning |
| --- | --- |
| expected, observed | Planned request slots and distinct recorded slots |
| expectedComparisons, comparisons | Planned and supported field comparisons against the first GET on that path |
| stoppedEarly | Missing trailing slots after an explicit app stop |
| gapCount, gaps | Missing, duplicate, reordered or invalid observations and unreported HTTP failures |
| maskedCount, masked | Field observations blocked by HTTP failure, absent data or a missing baseline |

Each list has at most 16 entries per report. Counts cover all entries.
Indices are zero-based. Resolve row in results, probe in checks.paths and
field in checks.fields. The phase is before, boundary or after. The report
does not copy URLs or response values into these lists.

A slot covers one elapsed hour starting at the planned request time, using
timestamps with explicit offsets. This separates repeated local hours and
handles half-hour transitions. A successful response with a missing pointer
blocks that field. A changed value still counts as a comparison. The map
infers coverage from the matrix runner's sampling and failure records. It
cannot authenticate a report, detect an omitted successful-response field
failure in edited JSON, or measure application code coverage.

A gap or a current run stopping short makes the comparison inconclusive
(exit 2). A previous explicit stop can be verified against a complete new
run. With intact slots a new failure or an unverified disappearance fails
the gate (exit 1). An unchanged known failure can still yield exit 0.
Check currentOk before claiming the app passed.

## Reproduce the experiment

From the checkout with Node 24, run

```sh
git worktree add --detach ../matrix-reference 99f9fe6
node benchmarks/matrix-coverage.mjs ../matrix-reference
```

The driver runs nine fresh local app copies across UTC leap day, Amsterdam
spring forward and Lord Howe fall back. In each zone it measures a real
field change, a repair and a first GET returning 503. It also removes one
recorded boundary sample from a copy of the clean report to simulate a
partial export. Both implementations compare the same reports.

On Linux with Node 24.22.3 the reference marked all six masked or missing
observations as removals. The candidate marked zero as removals. Both
confirmed three repairs and raised zero alarms on three clean pairs.
An HTTP error already failed the old gate. The error was claiming the
old field issue had disappeared. Missing samples could also pass the gate.

Five measured rounds after warmup took median 14.75 ms before and 37.26 ms
after for 900 in-memory comparisons under concurrent load. This extra
validation costs time. The measurement excludes app launches and file I/O.
The small synthetic workload gives no general error rate or speed ranking.
