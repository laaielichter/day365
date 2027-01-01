# Turn a source scan into reviewable journeys

From a checkout run

```sh
node bin/day365.mjs scan demo --probe /invite --seed 42 --ttl-minutes 129600 --json
```

With MCP use `scan` with `dir`, `probe`, `seed` and optional `ttl_minutes`.
The original scan exit status still reflects static findings. Source excerpts
may be private. Keep them local.

Review `discovery.scenarios`. Each entry has a reason to investigate,
up to five source locations and a journey. Only the returned scan hits
contribute suggestions. The scanner cannot know whether the route exercises
that code. Inspect the handler and add assertions from the contract.
Only save the selected `journey` object. Use `plan_journey` to check it
before running against synthetic data.

Calendar probes use 2028. Each test starts at the same instant in UTC and
a zone of interest. Amsterdam and Lord Howe cover hour and half-hour
changes. The seed varies the minutes around a boundary. Replay the saved
JSON to keep the exact sample positions even when source order changes.
The seed leaves app randomness alone. Wall time continues between jumps.

Timer overflow suggestions probe for unexpectedly early execution.
Expiry probes sample one minute before and after the supplied lifetime
from startup. If expiry starts at login, add login first. Without a known
lifetime, expiry is listed in `skipped`. All generated requests are GETs.
A successful response alone cannot establish business correctness.
