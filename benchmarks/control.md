# Distinguish workload growth from simulated time

Run `node --test --test-name-pattern="resource growth" test/day365.test.mjs`.
Identical synthetic samples used to yield four findings. They now yield zero.
A growing year with a flat control still yields four, as does a year growing
three times faster than a growing control. These are fixture results.

The comparison requires complete runs, equal request counts, matching ordered
request days, methods and URLs for new simulations, and matching probe days,
paths and statuses. Heap, timer and file samples must also align for their
respective comparisons. Each trend must meet the existing thresholds in both
runs. Suppression requires at least as much absolute growth in the control.
This heuristic cannot distinguish request bodies, initial storage contents
or nondeterministic background work. Inspect raw recordings if these vary.

## Scheduler analysis benchmark

```sh
git worktree add --detach ../control 8aae594
node benchmarks/calendar.mjs ../control
```

Four daily jobs in four zones over 365 days each miss one run. The benchmark
checks full finding equality, alternating implementation order over five rounds.
The change reuses a date formatter per job. On Linux and Node 24.22.3 under
concurrent test load, the median fell from 2426.30 ms to 58.23 ms.
The individual measurements in ms were

| Round | Original | Updated |
| --- | ---: | ---: |
| 1 | 2426.30 | 77.68 |
| 2 | 1411.29 | 18.58 |
| 3 | 1647.39 | 16.65 |
| 4 | 2695.82 | 58.23 |
| 5 | 3435.17 | 86.90 |

This measures analysis of recorded events only. Full runs include app startup,
I/O, scheduler execution and garbage collection.
