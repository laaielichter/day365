# Does a Python clock also move SQLite?

The fixture creates one in-memory SQLite ledger at 23:30 UTC on 28 February
2028. It inserts a row using DEFAULT CURRENT_TIMESTAMP. One hour later,
Python and SQL should both show leap day. The row should keep its old date.
All four adapters use the same Python module, SQL, expected values and runtime.

From a clean checkout after npm ci, use a temporary virtual environment
outside the fixture folder. The optional libraries are benchmark tools only.

```sh
envdir=$(mktemp -d)
python3 -m venv "$envdir"
"$envdir/bin/python" -m pip install freezegun==1.5.5 time-machine==3.6.0
"$envdir/bin/python" benchmarks/sqlite/compare.py
```

On Linux add `--libfaketime <library-file>` for the fourth adapter.
Use a trusted local library. Only the child process receives LD_PRELOAD.
The harness supplies a temporary clock file, disables caching and leaves
monotonic time alone. No system time or persistent database changes.

## Measured scope

[Raw output](linux.jsonl) from Linux with Python 3.12.14, Node 24.22.3,
Day365 0.8.1, the versions above and Debian libfaketime 0.9.10-2.1.
Each round rotates the starting engine. All checks had the same outcome
across the four rounds. The sample size is small and other tests were running.

| Adapter | Python UTC day | SQLite current day | Stored default | Median wall ms |
| --- | --- | --- | --- | ---: |
| Day365 | pass | pass | pass | 2384 |
| time-machine | pass | miss | miss | 1397 |
| Freezegun | pass | miss | miss | 2073 |
| libfaketime | pass | pass | pass | 2185 |

Each duration includes a fresh process. Day365 also copies the app,
starts HTTP, performs readiness and sends two GETs. The other adapters
call the sampling function directly. Timings reflect those different
workflows and cannot establish engine speed. Day365 uses one CLI journey.
The others use one driver process each. No agent calls are timed.

The two Python libraries control Python time APIs. SQLite's native clock
is outside their documented scope. A miss means the combined clock
contract was unmet. This test does not measure general bug detection,
false positives or support for other databases. The Day365 adapter requires
the entire journey to pass and stops with an error on regression.

See [Freezegun](https://github.com/spulec/freezegun),
[time-machine](https://time-machine.readthedocs.io/en/latest/usage.html)
and [libfaketime](https://github.com/wolfcw/libfaketime).
