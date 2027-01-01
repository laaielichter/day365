// What an agent can do with Day365. The MCP server and the commands open, travel, get, logs and close all use this.
import { journey, planJourney, runJourney } from './journey.mjs';
import { reduce, materialize } from './reduce.mjs';
import { edges, plan, matrix } from './matrix.mjs';
import { steps, watch, runSteps, watchField } from './steps.mjs';
import { compare, loadReport } from './compare.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { launch, run } from './runner.mjs';
import { analyse } from './detect.mjs';
import { contrast, experiment, planContrast } from './contrast.mjs';
import { report, hint } from './report.mjs';
import { scan } from './scan.mjs';
import { after, moment, show, MOMENTS } from './clock.mjs';

const DAY = 864e5, zone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const clean = (l) => l.replace(/\x1b\[[0-9;]*m/g, '');
/** A stack trace without the lines of the language and its libraries: they cost an agent much and tell little. */
const short = (lines, work) => {
  const out = []; let skip = false;
  for (const l of lines) {
    if (/^\s*[~^]+\s*$/.test(l)) continue;
    if (/^\s+File "/.test(l)) { skip = !l.includes(work) || /site-packages/.test(l); if (skip) continue; } else if (skip && /^\s{4}/.test(l)) continue; else skip = false;
    if (/^\s+at .*(node:|node_modules)/.test(l)) continue;
    out.push(l.replaceAll(`${work}/`, ''));
  }
  return out;
};
const str = (description, more) => ({ type: 'string', description, ...more }), num = (description, more) => ({ type: 'integer', description, ...more });
const strings = (description) => ({ type: 'array', items: { type: 'string' }, description });
const database = (name, image) => ({ description: `Give the app an empty ${name} on simulated time, in DATABASE_URL and the usual variables. Needs Docker. true, or an image such as ${image}.`, anyOf: [{ type: 'boolean' }, { type: 'string' }] });
const START = {
  command: { ...strings('The command that starts the app, one item per word: ["node", "server.js"] or ["python", "app.py"]. It must listen on $PORT, or give port.'), minItems: 1 },
  cwd: str('Folder of the app. Default: the current one. The app runs in a copy of it.'),
  start: str('First simulated moment, such as 2027-01-01 or 2027-01-31T12:00. Default: now.'),
  tz: str('Time zone, such as Europe/Amsterdam. Choose one with daylight saving. Default: that of this computer.'),
  port: num('Port the app listens on, if it ignores $PORT.'), ready: str('Path that answers when the app is up. Default: /'),
  env: { type: 'object', additionalProperties: { type: 'string' }, description: 'Extra environment variables. {postgres} and {mysql} stand for user:password@host:port/name.' },
  postgres: database('PostgreSQL', 'postgis/postgis:17-3.5'), mysql: database('MySQL', 'mariadb:11'),
  allow_net: strings('Other machines that the app may reach. Default: none, so that a simulated year sends no real mail or payments. Ask the user first.'),
};
const APP = str('Which app, as given by open_app. Not needed when one is open.');
const WAIT = num('Answer after this many seconds, even when it is not done. Then call wait. Default 45.', { minimum: 0, maximum: 3600 });

const CALENDAR = {
  year: num('Calendar year. Default current UTC year.', { minimum: 1970, maximum: 9998 }),
  zones: { ...strings('Time zones. Default UTC, Europe/Amsterdam and America/New_York.'), minItems: 1, maxItems: 8 },
  cases: { type: 'array', items: { type: 'string', enum: edges }, minItems: 1, maxItems: edges.length, description: 'Default all. month-end is January into February.' },
};
const { start, tz, ...MATRIX_START } = START;
const BASELINE = str('Optional path to a reference JSON report relative to cwd. Return only the comparison. Pin start or year for reproducible coverage.');
const recipe = {
  type: 'object', additionalProperties: false, required: ['schema','source','keep'],
  properties: { schema: { const: 'day365.reduction.v1' }, source: { type:'string', pattern:'^[0-9a-f]{64}$' },
    keep: { type:'array', minItems:1, maxItems:64, items: {
      type:'object', additionalProperties:false, required:['step'], properties: {
        step:{type:'integer', minimum:1, maximum:64}, through:{type:'integer', minimum:2, maximum:64}, minutes:{type:'integer', minimum:1},
        omit:{type:'array', maxItems:32, items:{type:'integer', minimum:0, maximum:31}}
      }
    } }
  }
};
export const TOOLS = [
  { name: 'reduce_journey', title: 'Minimize one reproducible HTTP failure', required: ['command','journey'],
    properties: { command: START.command, cwd: START.cwd, journey, budget: num('Maximum fresh launches including confirmation. Default 16.', {minimum:2,maximum:32}), wait_seconds: WAIT },
    description: 'One zone. Repeats and modifies requests, including writes. Use only disposable synthetic fixtures. Returns a recipe after fresh confirmation. Review with plan_journey before replay. Cooperative two-minute limit.' },
  { name: 'plan_journey', title: 'Preview an API journey across time zones', readOnly: true, required: ['journey'], properties: { journey },
    description: 'Validate the full sequence and preview local times, methods and paths without running the app. Review writes before running.' },
  { name: 'run_journey', title: 'Test an API journey across time zones', required: ['command','journey'],
    properties: { ...MATRIX_START, journey, baseline: BASELINE, wait_seconds: WAIT,
      max_zones: num('Run this many new zones before returning a CHECKPOINT. Default all.', {minimum:1, maximum:8}),
      resume: str('Path relative to cwd to a trusted checkpoint. Same journey, command and app revision required. Never use to verify fixes.') },
    description: 'Run up to 64 request and time steps in each zone. Each zone gets a fresh app and cookie jar. Use expect for multiple JSON checks and stable for unchanged fields on repeated GETs. Stops at the first failure per zone. Use disposable data and authorized writes only.' },
  { name: 'compare_reports', title: 'Find regressions between two Day365 reports', readOnly: true, required: ['before','after'],
    properties: { before: str('Path to the reference JSON report.'), after: str('Path to the current JSON report.') },
    description: 'Compare two run_year, run_journey or run_matrix report files offline. Highlights added, earlier and escalated findings. ok means comparable without regressions. Check currentOk for existing failures.' },
  { name: 'plan_matrix', title: 'Preview calendar boundaries', readOnly: true, properties: CALENDAR,
    description: 'List local start, boundary and end times and skipped cases for run_matrix. Runs no app.' },
  { name: 'run_matrix', title: 'Test calendar boundaries across time zones', required: ['command'],
    properties: { ...MATRIX_START, ...CALENDAR, baseline: BASELINE, probes: strings('GET paths expected to return 2xx. Default /.'),
      stable: strings('JSON pointers that must exist and stay equal on every path, e.g. /plan/active.'), wait_seconds: WAIT },
    description: 'Start a fresh app per case and zone. Check endpoints one hour before, at and an hour after each boundary. No cookies or scenario. Merge retry into original arguments to repeat one failure.' },
  { name: 'scan', title: 'Find time bugs in source code', readOnly: true, properties: { dir: str('Folder to read. Default: the current one.'),
      probe: str('Optional local GET path for reviewable journey suggestions. No query.'),
      seed: num('Boundary sampling seed for the probe.', {minimum:0,maximum:4294967295}),
      ttl_minutes: num('Known lifetime for expiry suggestions.', {minimum:2,maximum:525600}), limit: num('At most this many places. Default 60.', { minimum: 1, maximum: 500 }) },
    description: 'Start here. Reads JavaScript, TypeScript, Python and SQL and lists every place that depends on time: bugs that are certain, risks to prove, and promises to test. Also guesses how to start the app. Takes seconds and runs nothing.' },
  { name: 'open_app', title: 'Start an app on simulated time', required: ['command'], properties: { ...START, wait_seconds: WAIT },
    description: 'Starts a Node or Python app in a copy of its folder, with a clock that you control. Then use travel and request to see how it behaves on another date. Use this to reproduce or prove one time bug.' },
  { name: 'contrast_journey', title: 'Isolate one elapsed-time change', required:['experiment'],
    properties:{experiment, command:START.command, cwd:START.cwd, wait_seconds:WAIT},
    description:'Omit command for a dry run. Otherwise repeat a single-zone journey in four fresh apps (A B B A), changing only one elapsed jump. Observe scalar fields on matching GETs. Differences need human review. REGRESSION requires a repeated check failure. Use disposable fixtures and authorized repeated writes.' },
  { name: 'run_steps', title: 'Run a compact sequence on an open app', required: ['steps'], properties: { app: APP, steps, wait_seconds: WAIT },
    description: 'Batch up to 64 ordered request and travel steps with shared cookies. Stops at the first failed check. Returns timestamps and statuses without bodies or logs. Earlier actions are not rolled back. Only send authorized requests.' },
  { name: 'watch_field', title: 'Find the first observed JSON change', required: ['path', 'field', 'by'], properties: { app: APP, ...watch, wait_seconds: WAIT },
    description: 'On an open app, GET a path now and at each interval. Stop on the first changed or missing JSON field or non-2xx response. Returns the last good and first bad sample without field values.' },
  { name: 'travel', title: 'Move the clock of the app', properties: { app: APP, by: str('How far: 90m, 6h, 31d, 2w, 1mo or 1y.'), to: str(`Or where to: a date, a local date with a time, or ${Object.keys(MOMENTS).join(', ')}. A named moment stops one hour before it, so go on with by: 2h to pass it.`), watch: strings('Paths to GET after every step, such as ["/invoices"]. Travel stops when one answers with another status than before.'), step: str('Size of a step. Default 1d. Take 1h to find the hour of a problem.'), stop_at_problem: { type: 'boolean', description: 'Stop on the first day with a crash, a new error in the log or a changed status. Default true.' }, wait_seconds: WAIT },
    description: 'Moves the clock forward. Every timer, cron job and timeout in between really runs. Stops at the first problem and tells what happened on the way. The clock never goes back: open the app again for that.' },
  { name: 'request', title: 'Send a request to the app', required: ['path'], properties: { app: APP, path: str('Path with query, such as /login?next=/'), method: str('Default: GET, or POST when there is a body.'), body: { description: 'Text, or an object to send as JSON.' }, headers: { type: 'object', additionalProperties: { type: 'string' } } },
    description: 'Sends an HTTP request at the simulated moment. Keeps cookies between requests, and drops them when they expire on simulated time.' },
  { name: 'logs', title: 'Read the log of the app', readOnly: true, properties: { app: APP, find: str('Only lines with this text.'), last: num('How many lines. Default 40.', { minimum: 1, maximum: 1000 }) }, description: 'Shows what the app printed, with the simulated date.' },
  { name: 'close_app', title: 'Stop the app', properties: { app: APP }, description: 'Stops the app and removes its copy and its databases.' },
  { name: 'run_year', title: 'Run a whole year and report what breaks', required: ['command'], properties: { ...START, baseline: BASELINE, days: num('How far. Default 365.', { minimum: 1, maximum: 3700 }), probes: strings('Pages to visit every simulated day. Default: /'), scenario: str('File with daily actions and promises. Default: day365.scenario.mjs in the folder, if it exists.'), wait_seconds: WAIT },
    description: 'The full check. Runs the app through a year and reports crashes, failing pages, broken promises, missed or doubled jobs, new errors and growing memory. Every finding has the day, the place in the code, a hint and a command that checks it again fast.' },
  { name: 'wait', title: 'Wait for something that is still running', readOnly: true, required: ['id'], properties: { id: str('The id that the earlier call gave.'), wait_seconds: WAIT }, description: 'Gives the result of open_app, travel, run_steps, watch_field, contrast_journey, reduce_journey, run_journey, run_matrix or run_year when that took longer than wait_seconds.' },
].map(({ name, title, description, properties, required, readOnly }) => ({
  name, title, description, inputSchema: { type: 'object',
    properties: ['plan_journey', 'run_journey'].includes(name) ? { ...properties, recipe } : properties, ...(required ? { required } : {}), additionalProperties: false },
  annotations: { title, readOnlyHint: !!readOnly, destructiveHint: ['reduce_journey','contrast_journey'].includes(name), idempotentHint: !!readOnly, openWorldHint: false },
}));

function options(a) {
  if (!Array.isArray(a.command) || !a.command.length) throw new Error('command is a list with one item per word, such as ["node", "server.js"]');
  const tz = a.tz ?? zone();
  try { new Intl.DateTimeFormat('en', { timeZone: tz }); } catch { throw new Error(`unknown time zone ${tz}`); }
  const cwd = path.resolve(a.cwd ?? '.');
  if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`${cwd} is not a folder`);
  return { command: a.command.map(String), cwd, tz, start: a.start === undefined ? undefined : moment(a.start, Date.now(), tz), port: a.port, ready: a.ready, env: a.env ?? {}, postgres: a.postgres, mysql: a.mysql, allowNet: a.allow_net ?? [] };
}

/** Cookies like a browser keeps them, but on the clock of the app. */
class Jar {
  all = new Map();
  store(headers, now) {
    for (const c of headers['set-cookie'] ?? []) {
      const [pair, ...rest] = c.split(';'), i = pair.indexOf('='), o = Object.fromEntries(rest.map((x) => { const [k, ...v] = x.trim().split('='); return [k.toLowerCase(), v.join('=')]; }));
      const until = o['max-age'] !== undefined ? now + o['max-age'] * 1000 : o.expires ? Date.parse(o.expires) : Infinity;
      this.all.set(pair.slice(0, i).trim(), { value: pair.slice(i + 1).trim(), until });
    }
  }
  send(now) { for (const [k, c] of this.all) if (c.until <= now) this.all.delete(k); return [...this.all].map(([k, c]) => `${k}=${c.value}`).join('; '); }
}

class Session {
  constructor(id, app) { this.id = id; this.app = app; this.jar = new Jar(); this.first = new Map(); this.told = new Set(); this.marks = []; this.gone = this.read = 0; }
  get rec() { return this.app.rec; }
  clock() { const ms = this.app.now(); return { now: show(ms, this.rec.tz ?? zone()), day: Math.floor((ms - this.rec.start) / DAY) }; }
  /** Lines since the last look. The app prints without a date, so remember when each part arrived. */
  mark() { const n = this.rec.logs.length; if (n > (this.marks.at(-1)?.n ?? 0)) this.marks.push({ n, at: this.clock().now }); }
  fresh(max = 20) { this.mark(); const l = short(this.rec.logs.slice(this.read).map((x) => clean(x.line)), this.app.work); this.read = this.rec.logs.length; return l.length > max ? [`... ${l.length - max} earlier lines, see logs`, ...l.slice(-max)] : l; }
  problems() {
    // Judge what happened so far like a full run, without the checks that need a whole year.
    const { app, rec } = this, r = { ...rec, days: Math.max(app.day, 1), exited: app.exited, stats: [], files: [] };
    return analyse(r, null).filter((f) => { const k = `${f.kind} ${f.title.replace(/\(.*/, '')}`; if (this.told.has(k)) return false; this.told.add(k); return true; }).map((f) => ({ ...f, hint: hint(f.kind) }));
  }
  async look(paths) {
    for (const p of paths) {
      const r = await this.app.request('GET', p, { headers: this.cookies() });
      this.jar.store(r.headers, this.app.now()); this.rec.probes.push({ day: this.app.day, path: p, status: r.status, ms: r.ms, error: r.error });
    }
  }
  cookies() { const c = this.jar.send(this.app.now()); return c ? { cookie: c } : {}; }
  async travel(a, progress) {
    const { app, rec } = this, tz = rec.tz ?? zone(), from = this.clock(), now = app.now();
    if ((a.by === undefined) === (a.to === undefined)) throw new Error('Give by or to, not both.');
    if (app.exited) throw new Error('The app has stopped. Open it again.');
    const end = a.by !== undefined ? after(now, a.by, tz) : moment(a.to, now, tz), step = a.step ? after(0, a.step, 'UTC') : DAY, stop = a.stop_at_problem !== false;
    if (end <= now) throw new Error(`It is ${from.now} in the app, and time cannot go back. Close the app and open it with an earlier start.`);
    if (end - now > 3700 * DAY) throw new Error('That is more than ten years.');
    if (!(step >= 6e4)) throw new Error('A step is at least one minute.');
    if (a.watch?.length && !a.watch.every((p) => rec.probes.some((x) => x.path === p))) await this.look(a.watch);
    const jobs = new Map(rec.events.filter((e) => e.type === 'job').map((j) => [`${j.pid}:${j.id}`, 0])), seen = rec.events.length;
    let problems = this.problems(), at = now;
    while (at < end && !app.exited && !(stop && problems.length)) {
      at = Math.min(end, at + step);
      app.day = Math.floor((at - rec.start) / DAY);
      await app.advance(at - rec.start);
      if (a.watch?.length && !app.exited) await this.look(a.watch); else await new Promise((r) => setTimeout(r, 2)); // let the last lines arrive
      this.mark(); problems.push(...this.problems());
      progress?.((at - now) / (end - now), this.clock().now);
    }
    for (const e of rec.events.slice(seen)) if (e.type === 'run') jobs.set(`${e.pid}:${e.id}`, (jobs.get(`${e.pid}:${e.id}`) ?? 0) + 1);
    const ran = rec.events.filter((e) => e.type === 'job').map((j) => ({ job: `${j.lib} ${j.expr}`, where: j.where, runs: jobs.get(`${j.pid}:${j.id}`) })), stopped = at < end;
    const blocked = [...new Set(rec.events.slice(seen).filter((e) => e.type === 'blocked').map((e) => e.host))];
    return { app: this.id, from: from.now, ...this.clock(), arrived: !stopped, problems, ...(a.watch?.length ? { watched: a.watch.map((p) => { const x = rec.probes.findLast((y) => y.path === p); return { path: p, status: x.status, ...(x.error ? { error: x.error } : {}) }; }) } : {}), ...(ran.length ? { jobs: ran } : {}), ...(blocked.length ? { blockedHosts: blocked } : {}), log: this.fresh(),
      ...(app.exited ? { next: 'The app has stopped. Read the log, fix it and open it again.' } : stopped ? { next: `Stopped at the first problem. Look with request and logs, or travel on to ${show(end, tz)}.` } : {}) };
  }
  async request(a) {
    if (this.app.exited) throw new Error('The app has stopped. Open it again.');
    if (!String(a.path).startsWith('/')) throw new Error('path starts with /');
    const r = await this.app.request(String(a.method ?? (a.body === undefined ? 'GET' : 'POST')).toUpperCase(), a.path, { body: a.body, headers: { ...this.cookies(), ...a.headers } });
    this.jar.store(r.headers, this.app.now());
    await new Promise((ok) => setTimeout(ok, 20)); // what it prints about this request
    const json = r.json, headers = Object.fromEntries(Object.entries(r.headers).filter(([k]) => !/^(connection|keep-alive|transfer-encoding|date)$/.test(k))); // Node writes the real date in there
    return { ...this.clock(), status: r.status, ...(r.error ? { error: r.error } : {}), ms: Math.round(r.ms), headers, ...(json !== undefined && r.text.length <= 20000 ? { json } : { text: r.text.slice(0, 20000), ...(r.text.length > 20000 ? { cut: r.text.length } : {}) }), log: this.fresh() };
  }
  logs({ find, last = 40 }) {
    this.mark(); let m = 0;
    const all = this.rec.logs.map((l, i) => { while (this.marks[m] && this.marks[m].n <= i) m++; return `${this.marks[m]?.at ?? ''} ${l.s === 'stderr' ? '! ' : ''}${clean(l.line)}`; }).filter((l) => !find || l.toLowerCase().includes(find.toLowerCase()));
    this.read = this.rec.logs.length;
    return { ...this.clock(), lines: all.length, log: all.slice(-last) };
  }
}

export class Toolbox {
  apps = new Map(); tasks = new Map(); count = 0;
  constructor({ patience = 45, note } = {}) { this.patience = patience; this.note = note; }
  app(id) {
    if (id === undefined && this.apps.size === 1) return this.apps.values().next().value;
    const s = this.apps.get(id);
    if (!s) throw new Error(this.apps.size ? `Which app? Open now: ${[...this.apps.keys()].join(', ')}` : 'No app is open. Use open_app first.');
    return s;
  }
  /** Long work goes on after the answer, because many clients give up after a minute. */
  async within(kind, seconds, tell, work) {
    const id = `${kind}-${++this.count}`, task = { state: 'starting', tell };
    task.done = work((s) => { task.state = s; task.tell?.(s); }).then((value) => ({ value }), (error) => ({ error }));
    this.tasks.set(id, task);
    return this.wait(id, seconds, tell);
  }
  async wait(id, seconds = this.patience, tell) {
    const task = this.tasks.get(id); let timer;
    if (!task) throw new Error(`Nothing with id ${id} is running. Its result was already given, or it never existed.`);
    task.tell = tell;
    const r = await Promise.race([task.done, new Promise((ok) => { timer = setTimeout(ok, seconds * 1000); })]);
    clearTimeout(timer);
    if (!r) return { running: true, id, state: task.state, next: `Not done yet. Call wait with id ${id}.` };
    this.tasks.delete(id);
    if (r.error) throw r.error;
    return r.value;
  }
  async call(name, a = {}, tell, signal) {
    const tool = TOOLS.find((t) => t.name === name);
    if (!tool) throw new Error(`There is no tool ${name}. There are: ${TOOLS.map((t) => t.name).join(', ')}`);
    const { properties, required = [] } = tool.inputSchema;
    for (const k of Object.keys(a)) if (!Object.hasOwn(properties, k)) throw new Error(`${name} has no ${k}. It has: ${Object.keys(properties).join(', ')}`);
    for (const k of required) if (a[k] === undefined) throw new Error(`${name} needs ${k}`);
    if (a.recipe !== undefined) a = { ...a, journey: materialize(a.journey, a.recipe) };
    switch (name) {
      case 'reduce_journey': {
        const o = options(a);
        return this.within('reduce', a.wait_seconds, tell, state =>
          reduce(a.journey, (spec, check) => runJourney(o, spec,
            app => new Session('reduce', app), message => { check(); state(message); }), a.budget, () => this.closed || signal?.aborted));
      }
      case 'plan_journey': return planJourney(a.journey);
      case 'run_journey': {
        const o = options(a);
        const before = a.baseline === undefined ? undefined : loadReport(path.resolve(o.cwd, a.baseline));
        if (before && (a.resume !== undefined || a.max_zones !== undefined)) throw new Error('FRESH_JOURNEY_REQUIRED');
        const resume = a.resume === undefined ? undefined : path.resolve(o.cwd, a.resume);
        if (before && before.schema !== 'day365.journey.v1') throw new Error('Expected a journey baseline');
        return this.within('journey', a.wait_seconds, tell, async state => {
          const result = await runJourney(o, a.journey, app => new Session('journey', app), state, { resume, maxZones:a.max_zones });
          return before === undefined ? result : compare(before, result);
        });
      }
      case 'compare_reports': return compare(loadReport(a.before), loadReport(a.after));
      case 'plan_matrix': return plan(a);
      case 'run_matrix': {
        const o = options(a);
        const before = a.baseline === undefined ? undefined : loadReport(path.resolve(o.cwd, a.baseline));
        return this.within('matrix', a.wait_seconds, tell, async state => {
          const result = await matrix(o, a, state);
          return before === undefined ? result : compare(before, result);
        });
      }
      case 'scan': return scan(a.dir ?? '.', a);
      case 'open_app': {
        const o = options(a);
        return this.within('open', a.wait_seconds, tell, async (state) => {
          const app = await launch({ ...o, days: 3700, note: (m) => { state(m); this.note?.(m); } }), s = new Session(`app-${++this.count}`, app);
          if (this.closed) { await app.stop(); throw new Error('Day365 is closing.'); }
          this.apps.set(s.id, s);
          return { app: s.id, ...s.clock(), tz: app.rec.tz, url: `http://127.0.0.1:${app.port}`, copy: app.work, ...(app.databases.length ? { databases: app.databases.map((d) => d.url) } : app.rec.nativeClocks.length ? { databaseClockFiles: app.rec.nativeClocks } : {}), log: s.fresh(), next: 'Create what you want to follow with request, then travel.' };
        });
      }
      case 'contrast_journey': {
        if (a.command === undefined) return planContrast(a.experiment);
        const o = options(a);
        return this.within('contrast', a.wait_seconds, tell, state =>
          contrast(o, a.experiment, app => new Session('contrast',app), state, () => this.closed || signal?.aborted));
      }
      case 'run_steps':
      case 'watch_field':
      case 'travel':
      case 'request': {
        const s = this.app(a.app);
        if (s.busy) throw new Error('The app is busy. Wait for the previous call.');
        s.busy = true;
        const work = async state => {
          try {
            if (name === 'request') return await s.request(a);
            if (name === 'run_steps') return await runSteps(s, a, state);
            if (name === 'watch_field') return await watchField(s, a, state);
            return await s.travel(a, (part, now) => state(`${Math.round(part * 100)}%, ${now}`));
          } finally { s.busy = false; }
        };
        return name === 'request' ? work() : this.within(name, a.wait_seconds, tell, work);
      }
      case 'logs': return this.app(a.app).logs(a);
      case 'close_app': { const s = this.app(a.app); this.apps.delete(s.id); await s.app.stop(); return { closed: s.id }; }
      case 'run_year': {
        const o = options(a), file = path.resolve(o.cwd, a.scenario ?? 'day365.scenario.mjs');
        if (fs.existsSync(file)) o.scenario = file; else if (a.scenario) throw new Error(`${file} does not exist`);
        Object.assign(o, { days: a.days, probes: a.probes ?? (o.scenario ? [] : ['/']) });
        const before = a.baseline === undefined ? undefined : loadReport(path.resolve(o.cwd, a.baseline));
        return this.within('year', a.wait_seconds, tell, async (state) => {
          const progress = (d, n, date) => state(`day ${d} of ${n}, ${date.toISOString().slice(0, 10)}`);
          const result = report(await run({ ...o, note: state, progress }), { ...o, scenario: o.scenario && path.relative(o.cwd, o.scenario) });
          return before === undefined ? result : compare(before, result);
        });
      }
      case 'wait': return this.wait(a.id, a.wait_seconds, tell);
    }
  }
  async close() { this.closed = true; await Promise.all([...this.apps.values()].map((s) => s.app.stop())); this.apps.clear(); }
}
