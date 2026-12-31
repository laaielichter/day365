# Timer ordering experiment

Run in a disposable checkout with Node 24 and npm ci. Install benchmark-only
tools outside the package. Run from the repository root on Linux.

```sh
deps=$(mktemp -d)
npm install --prefix "$deps" --ignore-scripts @sinonjs/fake-timers@15.5.0 @jest/fake-timers@30.5.2
export NODE_PATH="$deps/node_modules"
git worktree add --detach ../control 8aae594
for round in 1 2 3; do
  node benchmarks/timers.cjs sinon
  node benchmarks/timers.cjs jest
  node benchmarks/timers.cjs day365
  node benchmarks/timers.cjs day365 ../control
done
```

All engines schedule the same nested timers in test/apps/precision.cjs,
sample hrtime 50,000 times and advance one day. A nested promise cancels a
second timer at the same deadline. A mismatch exits 1. Check native Node with
`node -e "const read=require('./test/apps/precision.cjs');setTimeout(()=>console.log(read()),126000)"`.

Observed on Linux with Node 24.22.3, three runs under concurrent test load.
Median wall times include imports. Day365 starts a copied HTTP app and uses
three Toolbox calls plus teardown. The other engines run in process with
direct API calls. Timings describe these workflows, with no speed ranking
or optimization inferred. This experiment measures event fidelity only.
It cannot estimate general detection or false positive rates.

| Engine | Backward samples per run | Observed order in all three runs | Median ms |
| --- | --- | --- | ---: |
| 8aae594 | 25, 45, 44 | first, cancelled, promise, tick | 1939 |
| Updated Day365 | 0, 0, 0 | first, tick, promise | 2439 |
| Sinon fake timers | 0, 0, 0 | first, promise, tick | 205 |
| Jest modern timers | 0, 0, 0 | first, promise, tick | 221 |

## Scope of time control

The table describes documented mechanisms. Only the rows above have measurements.
Cron coverage means a scheduler can run through the clock in question. Results
depend on which APIs the scheduler uses. Each test must control outside state.

| Tool | Runtime and scope | Wall, monotonic and async behavior | DB and cron | Repeatability, detection and agents |
| --- | --- | --- | --- | --- |
| [Freezegun](https://github.com/spulec/freezegun) | Python process | freeze and tick, optional real asyncio monotonic time | external DB separate, no timer drain | explicit ticks, user assertions |
| [time-machine](https://time-machine.readthedocs.io/en/latest/usage.html) | CPython process | C-level wall functions, tick or freeze, async context | external DB separate, no cron driver | pin tick off, user assertions |
| [Sinon](https://github.com/sinonjs/fake-timers) | JS realm | manual wall shifts, hrtime and async timer drain | JS schedulers, external DB separate | deterministic queues, user assertions |
| [Jest](https://jestjs.io/docs/timer-mocks) and [Vitest](https://vitest.dev/guide/mocking/timers) | JS test environment | fake timers and async advance, configurable APIs | JS schedulers, external DB separate | test runner assertions and reports |
| [Node MockTimers](https://nodejs.org/api/test.html#class-mocktimers) | Node test context | Date and selected timers, explicit tick | selected JS timers only | built-in test API |
| [libfaketime](https://github.com/wolfcw/libfaketime) | dynamically linked processes | rate, offset and freeze, monotonic varies by configuration | separate preload for DB, scheduler dependent | real scheduling, user assertions |
| Day365 | copied Node or Python app | wall jumps with real time between jumps, short timers coalesced, incomplete worker coverage | SQLite and opt-in database containers, selected cron hooks | fixed schedules, control run, built-in findings, CLI and MCP |

Day365's Node duration counter pauses while virtual time is frozen. A busy
loop polling elapsed time can stall. The queue change applies during advance
when multiple timers are due. It does not reproduce every event loop phase.
