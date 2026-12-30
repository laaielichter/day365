# Changelog

## 0.7.1

- `--days` refuses zero, negative, broken and infinite values with a clear message, instead of starting a run that cannot end well. Thanks to @MakaBaka67! (#64, #109)

## 0.8.0

- Preview and replay a saved API journey in up to eight time zones with `plan_journey` and `run_journey`. Each zone has a fresh app and cookies. Failures show the step, local time and affected field.
- Check multiple values with `expect` and detect changed IDs with `stable` in both journeys and live step sequences.
- Try `npx day365 journey --demo` or download a journey from the website.

## 0.7.0

- Compare saved simulation reports offline with `compare_reports` or `day365 diff`. Flag new, earlier or more severe findings while counting known ones separately.
- Pass `baseline` to `run_year` or `run_matrix`, or use `--baseline` from the CLI, to receive only the comparison.
- Keep missing findings unverified when coverage differs. Generate both references with 0.7 or later.

## 0.6.0

- Run up to 64 requests, checks and time jumps on an open app in one call with `run_steps` or `day365 steps`. Cookies carry over. Failed checks stop the sequence.
- Find the first observed change to a JSON field with `watch_field` or `day365 watch`. Get the last good and first failing moments without spending context on response bodies.
- Requests and jumps on the same app now reject overlapping calls while a sequence runs.

## 0.5.0

- Preview calendar boundaries across time zones with `day365 matrix --plan` or `plan_matrix`.
- Check a fresh Node or Python app before, at and after each boundary with `day365 matrix` or `run_matrix`. Catch missing or changed JSON fields even on HTTP 200.
- Get local timestamps, skipped cases and focused retry arguments. Build a command on the Day365 website.

## 0.4.0

Made for coding agents of every kind.

- **MCP server.** `npx day365 mcp` works in Claude Code, Codex, Cursor, Gemini CLI, VS Code and every other MCP client. The Claude Code plugin starts it by itself.
- **Live time travel.** Open an app, send a request, jump to `1mo`, `dst`, `month-end`, `new-year` or `leap-day`, look, and go on. Every job in between really runs, and the clock stops at the first problem. In MCP, or from a shell with `open`, `travel`, `request`, `logs` and `close`.
- **`day365 scan`** lists the lines that depend on time in JavaScript, TypeScript, Python and SQL, with what goes wrong and what to test. It runs nothing.
- **Findings say what to do.** Each one has the line of code, a hint and a `recheck` command that runs only as many days as needed. Values that look secret are left out of that command.
- An app is now always stopped together with everything it started, also when Day365 itself is killed.

## 0.3.0

- **PostgreSQL, MySQL and MariaDB on simulated time.** `--postgres` and `--mysql` give the app an empty database in Docker that follows the simulated year: `NOW()`, `CURRENT_TIMESTAMP`, default values, all of it. It is gone afterwards and your own database is not touched. Works for Node and Python.
- Node: a connection that is still opening now holds the clock. Before, a short timeout around a query could fire too early.
- Node: `randomUUID()`, `scryptSync()` and other crypto calls without a callback no longer slow a run down.

## 0.2.2

- Python with asyncio: a connection that is still opening now holds the clock. Before, a timeout around it could fire too early, mostly on a Mac.

## 0.2.1

- Python on Windows: apps that use asyncio could stall for minutes or jump ahead of a reply. Day365 took the pair of sockets that wakes the event loop for a question without an answer.

## 0.2.0

- **Python.** `npx day365 -- python app.py` runs a Python 3.9+ app through a year. Threads, asyncio, Flask, FastAPI and Gunicorn keep their timing, and real work still holds the clock. A background thread that dies is a finding.
- **Daily jobs in Python.** Missed and double runs are found for APScheduler, `schedule` and Celery beat.
- **SQLite sees the simulated date**, in Python, `node:sqlite` and `better-sqlite3`. That covers `CURRENT_TIMESTAMP`, `datetime('now')` and the other date functions.
- A program that the app starts now begins at the simulated date. It used to begin on day 0.
- An app that Day365 cannot give a clock is refused. It used to be reported as healthy.
- Python environments are linked instead of copied.
- New versions publish themselves to npm and GitHub.

## 0.1.0

First version. Runs a Node app through a simulated year, with scenarios, promises, a control run, a demo and an agent skill.
