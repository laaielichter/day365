<p align="center">
  <a href="https://laaielichter.github.io/day365/"><img src="docs/planner.svg" alt="Your app works today. Will it work on day 365? A year planner fills up day by day and four days are circled in red." width="100%"></a>
</p>

<h1 align="center">Day365</h1>

<p align="center"><b>Fast-forward your Node or Python app through a year and see what breaks.</b><br>For coding agents and developers. MCP server included. No code changes, no account, no dependencies.</p>

<p align="center">
  <a href="https://github.com/laaielichter/day365/actions/workflows/ci.yml?query=branch%3Amain"><img src="https://github.com/laaielichter/day365/actions/workflows/ci.yml/badge.svg?branch=main&event=push" alt="Tests"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-14225C" alt="MIT license"></a>
  <img src="https://img.shields.io/badge/node-20%2B-14225C" alt="Node 20 or newer">
  <img src="https://img.shields.io/badge/python-3.9%2B-14225C" alt="Python 3.9 or newer">
  <a href="https://www.npmjs.com/package/day365"><img src="https://img.shields.io/npm/v/day365?color=14225C" alt="Version on npm"></a>
  <img src="https://img.shields.io/badge/dependencies-0-14225C" alt="No dependencies">
</p>

Tests check that your app works now. Keys expire in 90 days, clocks change in March, and a customer who joined on 31 January never gets a bill for February. You find out when a user does.

## Try it

```
npx day365 demo
```

A small shop with four planted bugs. A normal test passes. A year does not:

```
  365 days in 6.5 seconds, 1220 requests, time zone Europe/Amsterdam

  day   0  2027-01-01  BREAKS  a 30.0-day timer fires after 1 ms instead (Node limit is 24.8 days)
                               signup (shop.cjs:11:3)
  day  59  2027-03-01  BREAKS  promise broken: every customer is billed once a month
                               customer 11 (since 2027-01-31) got 0 invoices in 2027-02
  day  86  2027-03-28  BREAKS  promise broken: the nightly report runs every night
                               no report was made last night
  day  91  2027-04-02  BREAKS  GET /invite answers 500 instead of 200 (and never recovers)
```

## Replay an API journey across time zones

An account should keep its ID and paid plan across midnight. A login cookie should survive an hour, even if the clocks jump forward. Check both in one call.

Try `npx day365 journey --demo` for a self-contained leap day example. To use your own test app, save this as `account.json` and adapt the paths, login and fields.

```json
{
  "start": "2028-03-26T01:30",
  "zones": ["Europe/Amsterdam", "UTC"],
  "steps": [
    { "method": "POST", "path": "/login", "body": {"user": "demo"} },
    { "path": "/account", "stable": ["/id"], "expect": {"/plan": "paid", "/active": true} },
    { "by": "1h" },
    { "path": "/account", "stable": ["/id"], "expect": {"/plan": "paid", "/active": true} }
  ]
}
```

```sh
npx day365 journey account.json --plan
npx day365 journey account.json -- node server.js
```

The preview starts no app. It shows the local clock moving from 01:30 to 03:30 in Amsterdam and from 01:30 to 02:30 in UTC. Review the original file for writes, headers, query strings and bodies before running. A real run also makes a readiness request when each app starts.

- **MCP** calls `plan_journey` with the JSON object under `journey`. For `run_journey`, add `command` and optional app settings alongside `journey`. The app command stays outside the saved test.
- **Checks** use JSON pointers. `expect` checks multiple exact values in one response. `stable` compares with the first marked GET on the same path. Mark the pointer at least twice. Both options also work in `run_steps`.
- **Isolation** gives each of up to eight zones a fresh app copy and cookie jar. A run stops at the first failed step in each zone. Use disposable data because external databases can persist. Keep secrets out of saved files.
- **Results** include the one-based `failedStep`, time, HTTP status and failing pointer when available. Put `retryZones` into `zones` to repeat just the failures after a fix. Review writes before replaying. Exit codes are 0 for success, 1 for failed checks and 2 for setup errors.

[Build a journey in your browser](https://laaielichter.github.io/day365/#journey) or [read the demo file](https://github.com/laaielichter/day365/blob/main/demo/journey.json).

### Resume between zones

Use `journey account.json --max-zones 1 -- node server.js > part.json` to run one zone. Exit 3 means a checkpoint is ready. Continue with `journey account.json --resume part.json -- node server.js`. Keep the app revision and fixtures unchanged. [Read the handoff contract](docs/agent-testing.md#hand-off-a-journey-between-zones) before repeating writes. Verify fixes with fresh runs.

### Check clock drift and counter changes

From the repository checkout with Node 22.13+ try the [SQLite ledger](demo/ledger.json).
It commits a row, adds a column, rolls back a second insert and reopens the file
across a spring clock change. Use a disposable app copy.

```sh
cd demo
node ../bin/day365.mjs journey ledger.json -- node ledger.mjs > before.json
node ../bin/day365.mjs journey ledger.json --baseline before.json -- node ledger.mjs
```

- `"clock": {"/observed": 5000}` checks an integer epoch millisecond timestamp against the request start and end, allowing five seconds on either side. Use this for a current clock reading. A cached creation date should stay stable instead.
- `"delta": {"/retries": {"min": 0, "max": 2}}` checks change since the preceding marked GET on the same path. The first marked GET saves a number. Mark each pointer at least twice. Bounds are inclusive and either bound may be omitted.
- Preview `writes`, `elapsedMs` and the net `offsetChangeMinutes`. Requests consume real time between jumps. Use explicit offsets during repeated hours. Invalid calendar dates and missing local times in explicit targets fail before launch.

Journey reports use `day365.journey.v1`. Each zone has an ordered time and status trace. Comparison checks a fingerprint of the ordered input, plans and explicit launch settings excluding the worktree directory. Keep JSON key order and the command stable. An earlier stop or changed coverage leaves missing failures unverified. A fingerprint cannot certify code, inherited environment, database contents or report authenticity. Keep synthetic inputs and evidence private.

## Did the fix introduce a regression?

Keep a reference from the original app, then run the same checks after editing it. Pin the start and zone. Keep the reports private if the app prints secrets.

```sh
npx day365 --start 2028-01-01 --tz UTC --json -- node server.js > before.json
# After the change
npx day365 --start 2028-01-01 --tz UTC --baseline before.json -- node server.js
```

Already have two reports? Use `npx day365 diff before.json after.json` or MCP `compare_reports` with `before` and `after` file paths. Both work offline without starting the app. For a fresh run, `run_year`, `run_journey` and `run_matrix` accept a `baseline` path relative to the app folder. The CLI also accepts `matrix --baseline`. Save full JSON reports from 0.7 or later as references.

- **Exit 0** means no new, earlier or more severe findings. Check `currentOk` separately. Existing failures may remain.
- **Exit 1** means a regression, including new warnings or informational findings. Inspect `added`, `earlier` and `escalated`. A failure moving from day 90 to day 30 appears under `earlier` with `wasDay: 90`.
- **Exit 2** means an error or incomparable coverage. Missing findings go to `unverified` instead of `gone` if the new run ended sooner, settings differ or coverage metadata is missing.

Year comparisons match kind, title and selected source locations. Matrix comparisons match the zone, boundary, check and failing sample. Changing a message or moving a source line can look like a new finding. Keep the same test data, environment and scenario contents. Day365 cannot verify those from a report. [Compare approaches for coding agents](https://github.com/laaielichter/day365/blob/main/docs/agent-testing.md).

[Reduce a reproducible HTTP failure](docs/reduction.md) with `day365 reduce` or MCP `reduce_journey`. This repeats and modifies writes. Use only disposable synthetic fixtures.

## Run 49 operations in one agent call

With an app already open, use `run_steps` to chain up to 64 requests and jumps. Cookies follow simulated time. For example, check a test session after six hours.

```json
{
  "steps": [
    {"method":"POST","path":"/login","body":{"user":"demo"}},
    {"by":"6h"},
    {"path":"/account","status":200,"field":"/plan/active","equals":true}
  ]
}
```

Save the inner array as `steps.json` for the CLI. A request expects any 2xx unless you give a status. A field without `equals` must exist. Use `{"to":"month-end"}` for a named jump. A failed check stops the sequence and reports a one-based `failedStep`. Earlier writes remain in effect. Use test accounts, inspect state before retrying and keep credentials out of saved files.

```sh
npx day365 open --tz Europe/Amsterdam -- node server.js
npx day365 steps < steps.json
npx day365 watch /account /plan/active 24h 1h
npx day365 close
```

**When does it change?** Call `watch_field` with `{"path":"/account","field":"/plan/active","by":"24h","step":"1h"}`. It reads the field immediately and every simulated hour, including the end. A different value, missing field or non-2xx response stops the clock. Inspect `lastGood` and `firstBad`, then use `request` or `logs` for detail. Changes between samples can go unseen. Use a fixed interval of at least one minute, up to 2,000 intervals. CLI checks exit 1 on a failed assertion.

In a local Node example with a stable flag and a 1,024-character filler field, 25 GETs and 24 jumps took 49 separate tool calls and 32,245 bytes of JSON results. The same schedule took one `run_steps` call (2,112 bytes) or one `watch_field` call (84 bytes). These counts exclude opening, closing and MCP framing. All three send 25 GETs. Slow calls may also need `wait`.

## Does cache expiry lose data?

[Compare two elapsed times](docs/controlled-time.md) in four fresh copies of
a trusted test app. The demo checks a stable account ID at 59 and 61 minutes.
It distinguishes expected cache expiry from a repeated failed check.

## Test a calendar boundary in three requests

Does a paid account lose access at midnight even though the API still says HTTP 200? Preview the dates without starting your app, then check a field that should stay the same.

```sh
npx day365 matrix --plan --year 2028
npx day365 matrix --year 2028 --tz Europe/Amsterdam --tz America/New_York \
  --probe /account --stable /plan/active -- node server.js
```

Each case starts a fresh app copy. Day365 sends a GET one hour before the boundary, at the boundary and one hour later. Every response must be 2xx. Each optional `--stable` JSON pointer must exist and match its first value on that path. The report shows the time, path and failing field without printing the response body. Use test data and paths without secrets.

| Select with `--case` | What it crosses |
| --- | --- |
| `month-end`, `feb-end` | January into February, February into March |
| `leap-day`, `new-year` | Start of February 29, start of the following year |
| `clock-forward`, `clock-back` | First local offset change in each direction |

The default is all six cases in UTC, Amsterdam and New York for the current UTC year. Repeat flags for up to 8 zones, 8 paths and 12 fields. Unavailable dates appear in `skipped`. Exit codes are 0 for success, 1 for failed checks and 2 for setup errors, including an empty run.

When comparing matrices, inspect [matrixCoverage](docs/matrix-coverage.md).
If the first GET returns 503, a later 200 cannot establish that an ID stayed
stable. The previous finding stays in `unverified` until the check can run.

**MCP** uses `plan_matrix` for the preview and `run_matrix` for the checks. For example, pass this to `run_matrix` and merge a failing row’s `retry` into the same arguments after a fix.

```json
{"command":["python","app.py"],"year":2028,"zones":["Europe/Amsterdam"],"cases":["clock-back"],"probes":["/account"],"stable":["/plan/active"]}
```

These short checks are stateless and skip scenario files. Use live travel for login cookies and a full year for problems that build up over time. External databases can persist between cases. Use a disposable database. On Windows, Python can only use the computer’s zone.

## For coding agents

[Generate reviewable journeys from a scan](docs/discovery.md) with `day365 scan . --probe /account --seed 42 --json`. Supply the route and review each suggested check.

An agent tests what works now and calls it done. Day365 gives it a clock it can turn:

1. **Scan.** Lists every line that depends on time, with what goes wrong and when.
2. **Travel.** Opens the app and jumps to 28 March, a month end or 29 February. Every timer and cron job in between really runs.
3. **Run the year.** Each finding has the day, the line of code, a hint and a command that checks the fix in less time.

Claude Code gets the tools and the skill in one go:

```
/plugin marketplace add laaielichter/day365
/plugin install day365@day365
```

Codex:

```
codex mcp add day365 -- npx -y day365 mcp
```

Cursor, Gemini CLI, Windsurf, Cline and every other client with an `mcpServers` file:

```json
{ "mcpServers": { "day365": { "command": "npx", "args": ["-y", "day365", "mcp"] } } }
```

VS Code uses the same in `.vscode/mcp.json`, with `servers` instead of `mcpServers`.

| Tool | What it does |
| --- | --- |
| `scan` | finds time bugs in JavaScript, TypeScript, Python and SQL without running anything |
| `open_app` | starts the app in a copy of its folder, on a date you choose |
| `travel` | moves the clock by `31d` or `1mo`, or to a date, `dst`, `month-end`, `new-year` or `leap-day`, and stops at the first problem |
| `request` | sends a request at that moment, with cookies that expire on simulated time |
| `logs`, `close_app` | shows what the app printed, and stops it |
| `run_year`, `wait` | runs the full check, and hands over long runs before a client gives up |

An agent that only has a shell can do the same:

```
npx day365 scan
npx day365 open --start 2027-01-31T12:00 -- node server.js
npx day365 request POST /signup
npx day365 travel 1mo
npx day365 request /invoices
npx day365 close
```

These commands answer in JSON, and so does a full run with `--json`. The exit code is 0 when nothing broke, 1 when something did and 2 when it could not run. The [skill](skills/day365/SKILL.md) is plain text that any agent can follow.

## It finds real bugs

[Uptime Kuma](https://github.com/louislam/uptime-kuma) 2.5.13 can plan maintenance for every 3 days. It starts once and then never again until the server restarts. [Its users reported it](https://github.com/louislam/uptime-kuma/issues/8192). Day365 shows it in 85 seconds:

| 20 simulated days | Maintenance started on day |
| --- | --- |
| Version 2.5.13 | 1 |
| Same version with a two-line fix | 1, 4, 7, 10, 13, 16, 19 |

[Run this test yourself](examples/uptime-kuma.mjs). Verdaccio, Node-RED and json-server ran a full year on their default setup without a single false alarm.

## Use it on your app

```
npx day365 --tz Europe/Amsterdam -- node server.js
npx day365 --tz Europe/Amsterdam -- python app.py
npx day365 --tz Europe/Amsterdam --port 8000 -- uvicorn main:app --port 8000
```

Python 3.9 or newer works the same way, with threads and with asyncio. You still need Node 20 to run Day365 itself.

Your app must listen on `$PORT`, or pass `--port 3000`. Pick a time zone with daylight saving. Without any setup Day365 looks for:

- crashes, and pages that stop working
- errors that are new in the log
- Node timers above the 24.8-day limit, which fire at once
- background threads that die, in Python
- daily jobs that run twice or not at all. Node: `node-cron`, `croner` and `node-schedule`, loaded with `require`. Python: APScheduler, `schedule` and Celery beat
- memory, timers and files that keep growing

### PostgreSQL and MySQL

Add `--postgres` or `--mysql`. Your app gets an empty database that lives in the simulated year, so `NOW()`, `CURRENT_TIMESTAMP` and default values are right on every day:

```
npx day365 --postgres -- sh -c "npm run migrate && node server.js"
npx day365 --mysql=mariadb:11 -- node server.js
```

It runs in Docker, takes any PostgreSQL, MySQL or MariaDB image that is not Alpine, and is gone afterwards. Your own database is not touched. The address is in `DATABASE_URL`, `DB_HOST`, `PGHOST`, `MYSQL_HOST` and the names that go with them. Does your app want another form? Write it yourself:

```
npx day365 --postgres --env "DB=postgresql+asyncpg://{postgres}" -- python app.py
```

### Add promises

A promise is something that must stay true every day of the year. `npx day365 init` writes a file to fill in:

```js
// day365.scenario.mjs
export async function day({ request }) {
  await request('POST', '/signup');
}

export const promises = {
  'yesterday has a report': async ({ request, day }) => {
    const { json } = await request('GET', '/reports');
    return json.length >= day || `only ${json.length} reports after ${day} days`;
  },
};
```


## How it works

1. **Your app gets its own clock.** Day365 replaces every clock, timer and file time inside the app: `Date` and `setTimeout` in Node, `time`, `datetime`, `asyncio` and thread waits in Python. SQLite gets the simulated date too, and so do PostgreSQL and MySQL in Docker. Your computer keeps the real time.
2. **Time jumps when the app is idle.** The clock waits for queries, files, compression and child processes, so a timeout never fires early because time went fast.
3. **The same load runs again without time.** A crash or error that also happens when no day passes is not a time bug, so it is left out.

The app runs in a copy of its folder and its Node or Python code cannot reach other machines. A simulated year sends no real email. Read [what is protected and what is not](SECURITY.md).

## What it cannot do yet

- Only Node and Python.
- PostgreSQL and MySQL follow the clock only with `--postgres` and `--mysql`. Without them they answer `NOW()` with the real date, and Day365 lists the files where it sees this. In Node, SQLite works through `node:sqlite` and `better-sqlite3`.
- Python apps on gevent or eventlet, and countdowns in a Celery worker, keep the real clock.
- Python on Windows uses the time zone of the computer, not `--tz`.
- Without those two options, a database on your own machine is the real one. Use a test database.
- Timers shorter than a minute run once per simulated minute.
- Busy apps take longer. Uptime Kuma needs about 4 seconds per day.

## How it compares

Freezegun and Sinon let a test advance a clock. Day365 can also choose the dates for you. For 2028, the default matrix runs 16 cases across three zones and lists the two clock changes that UTC skips. The full-year runner checks for problems between those dates.

| | Runs the whole app, unchanged | Jobs and timers in between run | Database follows | Finds the bug for you | Made for agents |
| --- | --- | --- | --- | --- | --- |
| [freezegun](https://github.com/spulec/freezegun), [time-machine](https://github.com/adamchainz/time-machine), [mockdate](https://github.com/boblauer/MockDate) | no, inside a test | no | no | no | no |
| [Sinon](https://github.com/sinonjs/fake-timers), Jest and Vitest fake timers | no, inside a test | yes, without real I/O | no | no | no |
| [libfaketime](https://github.com/wolfcw/libfaketime) | yes | only at the speed you set | if you set it up there too | no | no |
| [Chrono Mock](https://github.com/donislawdev/ChronoMock) | yes, on Windows | sped up, at most a day a minute | no | no | JSON output |
| Day365 | yes, Node and Python | yes | PostgreSQL, MySQL, MariaDB, SQLite | yes | yes, calendar matrix, MCP, skill and JSON |

Need one function on a fixed date? Use the tools for tests: they are smaller and faster. Another language than Node or Python? Use libfaketime.

## Help

A false alarm is the most useful thing you can [report](https://github.com/laaielichter/day365/issues/new/choose). See [CONTRIBUTING.md](CONTRIBUTING.md).

MIT license. The font on the website is [Archivo](https://github.com/Omnibus-Type/Archivo), under the [Open Font License](docs/archivo-LICENSE.txt).
