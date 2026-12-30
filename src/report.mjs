// What a finding means and what to do with it, for the person or the agent that has to fix it.
const HINTS = {
  crash: 'Read the stack. Find which stored date, key or counter had this value on this day, and handle it.',
  exit: 'Nothing may stop the app because of a date. Catch the error where the timer or job starts, then fix its cause.',
  'timer-overflow': 'Store the date and check it on a regular timer or a cron job. A long timer is also lost when the app restarts.',
  status: 'Something that this page needs has expired or run out. Look for a key, token, certificate, session or fixed date with this lifetime, and renew it in time.',
  promise: 'The app does what the code says, but not what it promises. Check month ends, daylight saving, and dates that were read once at the start.',
  job: 'The clock skips or repeats this hour. Move the job out of 01:00 to 03:59, plan it in UTC, or make a second run harmless and catch up a missed one.',
  log: 'This line never appears on the first day. Decide if it is a real failure, and fix the cause instead of hiding the line.',
  slow: 'Look for a table, list or folder that only grows and is read as a whole. Add an index, a limit or a cleanup.',
  memory: 'Look for a Map, list, cache or listener that gets something every day and never loses it.',
  timers: 'Look for a timer that is started for every request or every day and never cleared.',
  disk: 'Ask if this must be kept. If not, remove old files on a schedule.',
};
const quote = (s) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `"${String(s).replace(/(["\\$`])/g, '\\$1')}"`);

/** The same run, but only until just after this day. */
export function recheck(opt, year, day) {
  const a = ['npx day365'], put = (k, v) => a.push(`--${k} ${quote(v)}`);
  put('days', String(Math.min(year.days, day + 2))); put('start', new Date(year.start).toISOString());
  if (year.tz) put('tz', year.tz);
  for (const k of ['port', 'ready', 'scenario']) if (opt[k]) put(k, String(opt[k]));
  for (const p of opt.probes || []) put('probe', p);
  for (const k of ['postgres', 'mysql']) if (opt[k]) a.push(typeof opt[k] === 'string' ? `--${k}=${quote(opt[k])}` : `--${k}`);
  for (const k of Object.keys(opt.env || {})) { if (/key|secret|token|pass|auth|url|dsn/i.test(k)) a.push(`--env ${k}="$${k}"`); else put('env', `${k}=${opt.env[k]}`); } // secrets do not belong in a report
  for (const h of opt.allowNet || []) put('allow-net', h);
  return `${a.join(' ')} -- ${opt.command.map(quote).join(' ')}`;
}

/** The report of a run, for machines. */
export function report({ year, control, findings }, opt) {
  const blocked = [...new Set(year.events.filter((e) => e.type === 'blocked').map((e) => e.host))];
  const list = findings.map((f) => ({ ...f, hint: HINTS[f.kind], recheck: recheck(opt, year, f.day) }));
  const broke = list.filter((f) => f.level === 'break'), next = [];
  if (broke.length) next.push('Start with the first break: read the code at `where`, fix the cause, then run its `recheck` command. Run the full year again at the end.');
  if (!list.length && !opt.scenario) next.push('Nothing broke, but no promises were checked. Write down what must stay true every day in a scenario file (npx day365 init) and run again.');
  if (year.nativeClocks.length) next.push('These files ask the database for the time: see databaseClockFiles. Run again with --postgres or --mysql, or say that this part was not simulated.');
  if (blocked.length) next.push('The app tried to reach blockedHosts and could not. Say that this part was not simulated.');
  if (year.tz === 'UTC') next.push('UTC has no daylight saving. Run again in a zone where users live, such as Europe/Amsterdam.');
  const scope = { start: new Date(year.start).toISOString(), days: year.days, probes: opt.probes ?? [],
    scenario: opt.scenario || null, control: opt.control !== false, postgres: opt.postgres ?? false, mysql: opt.mysql ?? false };
  return { ok: !broke.length, scope, days: year.exited ? year.exited.day : year.days, tz: year.tz, requests: year.requests, realSeconds: +(year.realMs / 1000).toFixed(1), blockedHosts: blocked, databaseClockFiles: year.nativeClocks, controlRun: !!control, findings: list, next };
}
export const hint = (kind) => HINTS[kind];
