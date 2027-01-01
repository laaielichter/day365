# Does one extra minute break the account?

A 200 response can hide a lost identifier. A changed response alone can also
be perfectly healthy. The demo has a one-hour cache and a separate promise
that the account ID stays the same. Run in a checkout with Node 20 or newer.

```sh
cd demo
node ../bin/day365.mjs contrast contrast.json --plan
node ../bin/day365.mjs contrast contrast.json -- node contrast.cjs
node ../bin/day365.mjs contrast contrast.json -- node contrast.cjs --fixed
```

The first command validates both schedules without launching anything. The
second should exit 1. Read the ordered steps in each arm. Across the Amsterdam
spring transition, A waits 59 minutes and B waits 61. The expired account
loses its ID twice in B at step 3. After the fix only /cached changes. Exit
0 still permits this difference. Check the original promise on the fixed app,
test an independent boundary and run the complete suite before accepting a fix.

## Input and evidence

Pass the contents of [contrast.json](../demo/contrast.json) as experiment to
MCP contrast_journey. Omit command to preview. To execute, add command as an
argument array and cwd as the disposable app directory. One call runs all
four trials. With wait_seconds set to zero, use wait with the returned id.
This replaces four separate journey executions and client-side comparison.
A basic journey also catches this particular broken assertion if given 61m.

- Use one explicit zone and at most 16 steps. Set jump to the one-based index
  of a by step between GETs with identical path and headers. Use distinct
  positive integer durations in m, h, d or w. Each arm allows up to 370 days.
- Select one to eight distinct JSON pointers of up to 128 characters each.
  Matching GETs sample scalars including null. Strings are limited to 4096
  characters. Use synthetic field names. The v1 report includes field names,
  statuses, local times and check failures. It omits response values and bodies.
- Each A B B A trial gets a fresh app copy and cookie jar. Review any writes
  before running. They can happen four times. Use trusted disposable fixtures,
  mock external services and isolate storage. Day365 is no sandbox. Cancellation
  of an active MCP invocation and the two-minute budget are cooperative between
  steps and launches. A returned task id requires wait. Closing the server
  also requests a stop. Previous writes cannot be undone.

The schema is day365.contrast.v1. through includes the failing step. untested
counts the suffix skipped after it. elapsedMs is based on the displayed request
start times at second resolution. The realized intervals for A and B must
separate in the intended direction by more than two seconds. firstDifference
is the first observed divergence after the intervention on the selected
fields, status or check outcome. A stableInControl field is a candidate for
review across the listed controlSamples. In the healthy demo /cached stays
constant in A and changes legitimately in B. Never promote it automatically.

| Exit | Code | Interpretation |
| --- | --- | --- |
| 0 | SAME, DIFFERENCE | Checks passed. Inspect observed changes. |
| 1 | REGRESSION | A passed and both B trials repeated an HTTP check failure. |
| 2 | UNSTABLE, PREFIX_MISMATCH, CONTROL_FAILED | Repeats disagreed, runs already differed or the control failed. |
| 2 | INCOMPLETE_CLOCK, INCOMPLETE_RUN, OVERLAPPING_WINDOWS | Clock limits, incomplete travel or transport, or insufficient separation. |
| 2 | MISSING_BASELINE, MISSING_FIELD | Selected data were unavailable without an independent failed check. |
| 2 | Setup or execution error | Inspect stderr. MCP returns a tool error. |

A B B A balances a linear ordering trend. Two repeats cannot establish
causation, rule out hidden state or reconstruct a thread schedule. The trace
covers HTTP steps and virtual travel. The app can consume real time between
steps. Use a larger margin for slow services.

## Evidence and prior work

Run `node benchmarks/contrast.mjs` from the root. Three paired rounds on Linux
with Node 24.22.3 under concurrent test load classified the broken version
three times and flagged zero of three repaired trials as regressions. Median
whole CLI times were 1411 ms and 1548 ms respectively. Each invocation made
eight scenario requests across four app launches, excluding readiness probes.
This is one synthetic defect. It does not estimate a population error rate.

[Sinon](https://github.com/sinonjs/fake-timers) supports asynchronous timer
advancement. [time-machine](https://time-machine.readthedocs.io/en/latest/usage.html)
can shift a process clock. Both can underpin custom experiments. Neither API
itself decides which HTTP differences violate an application promise.
Historical [promise ordering](https://github.com/sinonjs/fake-timers/issues/114)
and [asyncio](https://github.com/spulec/freezegun/issues/437) reports motivate
checking the actual scheduler. Current [Freezegun](https://github.com/spulec/freezegun)
documents real_asyncio. These reports do not establish current defects.

[Daikon](https://plse.cs.washington.edu/daikon/) describes likely invariants.
Here the scope is deliberately limited to selected scalar fields in one control.
[Zeller and Hildebrandt](https://www.st.cs.uni-saarland.de/publications/details/zeller-tse-2002/)
study reduction of failing inputs. Contrast holds the request sequence fixed
to test a specific timing hypothesis. Reduce the input separately if needed.
[FoundationDB simulation](https://apple.github.io/foundationdb/testing.html)
controls scheduling inside its simulation framework. These real process
trials give weaker determinism and require no port to such a framework.
