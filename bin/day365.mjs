#!/usr/bin/env node
import { compare, loadReport } from '../src/compare.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from '../src/runner.mjs';
import { report } from '../src/report.mjs';

const help = `day365: fast-forward your Node or Python app through a year and see what breaks.

  day365 [options] -- node server.js
  day365 [options] -- python app.py
  day365 contrast experiment.json --plan   preview four controlled runs
  day365 contrast experiment.json -- node app.js
  day365 demo         see it work on a small shop with four planted bugs
  day365 init         write a day365.scenario.mjs to fill in
  day365 scan [dir] --probe /account [--seed 42] [--ttl-minutes 60] --json
  day365 scan [dir]   list what depends on time in the source code
  day365 matrix [--plan] [--year 2028] [--tz UTC] [--case leap-day]
                [--probe /account] [--stable /plan/active] -- node server.js
       Repeat --tz, --case, --probe or --stable. --plan needs no command.
       Cases: month-end, feb-end, leap-day, new-year, clock-forward, clock-back
  day365 reduce test.json -- node app.js    repeat synthetic writes in fresh apps
  day365 replay test.json reduction.json [--plan] [-- node app.js]
  day365 journey --demo               replay the built-in leap day example
  day365 journey test.json --plan      preview steps and local dates
  day365 journey test.json -- node server.js
  day365 journey test.json --max-zones 1 -- node server.js > checkpoint.json
  day365 journey test.json --resume checkpoint.json -- node server.js
  day365 diff before.json after.json   compare saved years, journeys or matrices
  day365 mcp          MCP server for coding agents

Travel with one app that stays open. Every command answers in JSON:
  day365 open [options] -- node server.js
  day365 travel 31d                    or 6h, 2w, 1mo, 1y, 2027-03-28T01:30,
                                       dst, month-end, new-year, leap-day
         --watch <path>  visit it after every step   --step 1h  smaller steps
         --keep-going    do not stop at the first problem
  day365 request [METHOD] <path> [body]
  day365 steps < steps.json          ordered requests and jumps, stop on failure
  day365 watch /account /plan/active 7d [1h]
  day365 logs [text]
  day365 close

Options:

  --probe <path>      page to visit every simulated day (repeatable, default /)
  --scenario <file>   daily user actions and promises to check
                      (default: day365.scenario.mjs, if it exists)
  --days <n>          positive whole number of days (default 365)
  --start <date>      first simulated day (default now)
  --tz <zone>         time zone, e.g. Europe/Amsterdam (default: yours)
  --port <n>          port the app listens on (1–65535), if it ignores $PORT
  --ready <path>      path that shows the app is up (default /)
  --postgres[=image]  give the app an empty PostgreSQL on simulated time, in
                      $DATABASE_URL. Needs Docker. Default image: postgres:17
  --mysql[=image]     the same with MySQL or MariaDB, for example mariadb:11
  --env K=V           extra environment variable (repeatable). {postgres} and
                      {mysql} stand for user:password@host:port/name
  --allow-net <host>  let the app reach this host (default: only this machine)
  --no-control        skip the control run
  --in-place          use the real folder instead of a copy. Changes your data.
  --baseline <file>   compare a year, journey or matrix with a saved JSON report
  --json              machine-readable output for agents
  --verbose           show the app's own output

Exit code: 0 nothing broke, 1 something broke, 2 could not run.`;

const argv = process.argv.slice(2), cut = argv.indexOf('--'), own = cut < 0 ? argv : argv.slice(0, cut), command = cut < 0 ? [] : argv.slice(cut + 1);
const o = { cwd: process.cwd(), command, probes: [], env: {}, allowNet: [], tz: Intl.DateTimeFormat().resolvedOptions().timeZone };
const fail = (m) => { console.error(`day365: ${m}`); process.exit(2); };
let json = false, baseline;
async function comparison(before, after) {
  const result = compare(before, after);
  await new Promise(resolve => process.stdout.write(JSON.stringify(result, null, 2) + '\n', resolve));
  process.exit(!result.comparable ? 2 : result.ok ? 0 : 1);
}
if (own[0] === 'contrast') {
  const plan = own.length === 3 && own[2] === '--plan';
  if (!own[1] || (plan ? command.length : own.length !== 2 || !command.length))
    fail('Use contrast experiment.json --plan or contrast experiment.json -- node app.js');
  const { Toolbox } = await import('../src/tools.mjs');
  const box = new Toolbox({ patience:300 });
  try {
    if (!fs.statSync(own[1]).isFile() || fs.statSync(own[1]).size > 1048576) fail('Use an experiment file up to 1 MiB');
    const experiment = JSON.parse(fs.readFileSync(own[1],'utf8'));
    let result = await box.call('contrast_journey', plan ? {experiment} : {experiment,command});
    while (result.running) result = await box.call('wait',{id:result.id});
    await new Promise(resolve=>process.stdout.write(JSON.stringify(result,null,2)+'\n',resolve));
    process.exit(plan || result.ok ? 0 : result.code === 'REGRESSION' ? 1 : 2);
  } catch (e) { fail(e.message); }
}
if (own[0] === 'diff') {
  if (own.length !== 3 || command.length) fail('Use day365 diff before.json after.json');
  try { await comparison(loadReport(own[1]), loadReport(own[2])); } catch (e) { fail(e.message); }
}
process.on('SIGINT', () => process.exit(130)); process.on('SIGTERM', () => process.exit(143)); process.on('SIGHUP', () => process.exit(129)); // and the app goes along
const here = (p) => fileURLToPath(new URL(p, import.meta.url));
if (own[0] === 'init') {
  if (fs.existsSync('day365.scenario.mjs')) fail('day365.scenario.mjs already exists');
  fs.copyFileSync(here('../src/template.mjs'), 'day365.scenario.mjs');
  console.log('Wrote day365.scenario.mjs. Fill in what your users do, then run: npx day365 -- node server.js (or python app.py)');
  process.exit(0);
}
const say = (v) => console.log(JSON.stringify(v, null, 2));
const live = async (tool, args) => {
  try {
    const out = await (await import('../src/live.mjs')).command(tool, args);
    await new Promise(resolve => process.stdout.write(JSON.stringify(out, null, 2) + '\n', resolve));
    process.exit(out.ok === false ? 1 : 0);
  } catch (e) { fail(e.message); }
};
if (own[0] === 'reduce' || own[0] === 'replay') {
  const reducing = own[0] === 'reduce', plan = own[3] === '--plan';
  if (own.length !== (reducing ? 2 : plan ? 4 : 3) || (plan ? command.length : !command.length))
    fail('Use reduce test.json -- node app.js or replay test.json reduction.json --plan or -- node app.js');
  const { Toolbox } = await import('../src/tools.mjs');
  const box = new Toolbox({ patience: 86400 });
  try {
    const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
    const args = { journey:read(own[1]) };
    if (!reducing) {
      args.recipe = read(own[2])?.recipe;
      if (!args.recipe) fail('Missing reduction recipe');
    }
    if (!plan) args.command = command;
    let out = await box.call(reducing ? 'reduce_journey' : plan ? 'plan_journey' : 'run_journey', args);
    while (out.running) out = await box.call('wait', { id:out.id });
    await new Promise(resolve => process.stdout.write(JSON.stringify(out, null, 2) + '\n', resolve));
    process.exit(out.ok === false ? 1 : 0);
  } catch (e) { fail(e.message); }
}
const journeyMode = own[0] === 'journey';
let journey, resume, max_zones;
if (journeyMode) {
  own.shift();
  if (own[0] === '--help' || own[0] === '-h') { console.log(help); process.exit(0); }
  if (own[0] === '--demo') {
    if (command.length || own.slice(1).some(a => a !== '--plan')) fail('Use journey --demo with optional --plan');
    own[0] = here('../demo/journey.json');
    o.cwd = here('../demo');
    command.push(process.execPath, 'shop.cjs');
  }
  if (!own[0] || own[0].startsWith('-')) fail('Use journey test.json --plan or journey test.json -- node server.js');
  const file = own.shift();
  try { journey = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { fail('Cannot read journey JSON file'); }
  if (own[0] && !own[0].startsWith('-')) fail('Expected journey options');
}
const spec = {}, testing = own[0] === 'matrix';
let preview = false;
if (testing && own[1] && !own[1].startsWith('-')) fail('matrix expects options');
if (testing) own.shift();
const opening = !testing && own[0] === 'open';
if (opening) own.shift();
else if (own[0] === 'mcp') { (await import('../src/mcp.mjs')).serve(); await new Promise(() => {}); }
else if (own[0] === 'keep') { process.removeAllListeners('SIGTERM'); process.removeAllListeners('SIGINT'); process.removeAllListeners('SIGHUP'); (await import('../src/live.mjs')).keep(); await new Promise(() => {}); }
else if (own[0] === 'steps') {
  if (own.length !== 1) fail('Pipe a JSON array to day365 steps');
  let steps;
  try { steps = JSON.parse(fs.readFileSync(0, 'utf8')); } catch { fail('Expected a JSON array on stdin'); }
  await live('run_steps', { steps });
} else if (own[0] === 'watch') {
  if (own.length < 4 || own.length > 5) fail('Use day365 watch /account /plan/active 7d 1h');
  const [, path, field, by, step] = own;
  await live('watch_field', { path, field, by, step });
} else if (own[0] === 'close') await live('close_app', {});
else if (own[0] === 'logs') await live('logs', own[1] ? { find: own.slice(1).join(' ') } : {});
else if (own[0] === 'request') {
  const a = own.slice(1), method = /^[a-z]+$/i.test(a[0] ?? '') ? a.shift() : undefined, [where, text] = a;
  if (!where) fail('request needs a path, such as: day365 request POST /login \'{"user":"a"}\'');
  let body = text; try { body = JSON.parse(text); if (typeof body !== 'object') body = text; } catch {}
  await live('request', { path: where, ...(method ? { method } : {}), ...(text === undefined ? {} : { body }) });
} else if (own[0] === 'travel') {
  const a = {}, rest = own.slice(1);
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--watch') (a.watch ??= []).push(rest[++i] ?? fail('--watch needs a path'));
    else if (rest[i] === '--step') a.step = rest[++i] ?? fail('--step needs a length of time');
    else if (rest[i] === '--keep-going') a.stop_at_problem = false;
    else if (rest[i].startsWith('--') || a.by || a.to) fail(`travel does not know ${rest[i]}`);
    else a[/^\+?\s*[\d.]+\s*[a-z]+$/i.test(rest[i]) ? 'by' : 'to'] = rest[i];
  }
  if (!a.by && !a.to) fail('travel needs a length of time or a date, such as: day365 travel 31d');
  await live('travel', a);
} else if (own[0] === 'scan') {
  const { scan } = await import('../src/scan.mjs');
  let dir, r;
  const settings = {};
  for (let i = 1; i < own.length; i++) {
    const flag = own[i];
    if (flag === '--json') continue;
    if (flag === '--probe') settings.probe = own[++i] ?? fail('Missing path');
    else if (flag === '--seed') settings.seed = Number(own[++i]);
    else if (flag === '--ttl-minutes') settings.ttl_minutes = Number(own[++i]);
    else if (flag.startsWith('--') || dir !== undefined) fail('Unknown scan argument');
    else dir = flag;
  }
  try { r = scan(dir ?? '.', settings); } catch (e) { fail(e.message); }
  if (own.includes('--json') || r.discovery) say(r);
  else {
    const c = (n, s) => (process.stdout.isTTY ? `\x1b[${n}m${s}\x1b[0m` : s), n = (x, w) => `${x} ${w}${x === 1 ? '' : 's'}`, mark = { bug: c(31, 'BUG '), risk: c(33, 'RISK'), ask: c(36, 'ASK ') };
    console.log(`\n  Read ${n(r.files, 'file')}: ${n(r.count.bug, 'bug')}, ${n(r.count.risk, 'risk')}, ${n(r.count.ask, 'promise')} about time\n`);
    for (const f of r.found) console.log(`  ${mark[f.level]}  ${f.where}\n        ${f.code}\n        ${f.why}\n        To test: ${f.promise}.\n`);
    if (r.more) console.log(`  And ${r.more} more. Scan a smaller folder to see them.\n`);
    if (r.start) console.log(`  Next: ${r.start}\n`);
  }
  process.exit(r.count.bug ? 1 : 0);
}
if (own[0] === 'demo') {
  own.shift();
  Object.assign(o, { cwd: here('../demo'), scenario: here('../demo/scenario.mjs'), start: Date.parse('2027-01-01T12:00:00Z'), tz: 'Europe/Amsterdam', probes: ['/invite'] });
  command.splice(0, command.length, process.execPath, 'shop.cjs');
}
for (let i = 0; i < own.length; i++) {
  const a = own[i], v = () => own[++i] ?? fail(`${a} needs a value`);
  if (journeyMode && !['--plan','--max-zones','--resume','--baseline','--env','--port','--ready','--allow-net','--json','--help','-h'].includes(a) && !/^--(postgres|mysql)(=.+)?$/.test(a)) fail(`journey does not support ${a}`);
  if ((testing || journeyMode) && a === '--plan') preview = true;
  else if (journeyMode && a === '--max-zones') max_zones = Number(v());
  else if (journeyMode && a === '--resume') resume = v();
  else if (testing && a === '--year') spec.year = Number(v());
  else if (testing && a === '--case') (spec.cases ??= []).push(v());
  else if (testing && a === '--stable') (spec.stable ??= []).push(v());
  else if (testing && a === '--tz') (spec.zones ??= []).push(v());
  else if (testing && ['--start', '--days', '--scenario', '--in-place', '--no-control', '--verbose'].includes(a)) fail(`matrix does not support ${a}`);
  else if (a === '-h' || a === '--help') { console.log(help); process.exit(0); }
  else if (a === '--probe') o.probes.push(v());
  else if (a === '--scenario') o.scenario = path.resolve(v());
  else if (a === '--days') { o.days = +v(); if (!Number.isSafeInteger(o.days) || o.days < 1) fail('--days must be a positive whole number'); }
  else if (a === '--start') { o.start = Date.parse(v()); if (Number.isNaN(o.start)) fail('--start is not a date'); }
  else if (a === '--tz') { o.tz = v(); try { new Intl.DateTimeFormat('en', { timeZone: o.tz }); } catch { fail(`unknown time zone ${o.tz}`); } }
  else if (a === '--port') { const raw = v(), n = /^\d+$/.test(raw) ? Number(raw) : NaN; if (!Number.isInteger(n) || n < 1 || n > 65535) fail(`--port must be a whole number from 1 to 65535, got ${raw}`); o.port = n; }
  else if (a === '--ready') o.ready = v();
  else if (a === '--env') { const [k, ...r] = v().split('='); o.env[k] = r.join('='); }
  else if (/^--(postgres|mysql)(=.+)?$/.test(a)) { const [, k, image] = /^--(\w+)(?:=(.+))?$/.exec(a); o[k] = image || true; }
  else if (a === '--allow-net') o.allowNet.push(v());
  else if (a === '--no-control') o.control = false;
  else if (a === '--in-place') o.inPlace = true;
  else if (a === '--baseline') {
    if (opening) fail('Use --baseline with a year, journey or matrix');
    try { baseline = loadReport(v()); } catch (e) { fail(e.message); }
    json = true;
  }
  else if (a === '--json') json = true;
  else if (a === '--verbose') { o.verbose = true; o.log = (l) => console.error(l); }
  else fail(`unknown option ${a}. Try --help`);
}
if (journeyMode) {
  const { Toolbox } = await import('../src/tools.mjs');
  if (!preview && !command.length) fail('journey needs --plan or an app command after --');
  const box = new Toolbox({ patience: 86400 });
  try {
    if ((preview || baseline) && (resume !== undefined || max_zones !== undefined)) fail('Checkpoints need a run without --baseline or --plan');
    if (preview && baseline) fail('--baseline needs a run');
    if (baseline && baseline.schema !== 'day365.journey.v1') fail('Expected a journey baseline');
    const args = { journey, command, resume, max_zones, cwd: o.cwd, env: o.env, allow_net: o.allowNet, port: o.port, ready: o.ready, postgres: o.postgres, mysql: o.mysql };
    let out = preview ? await box.call('plan_journey', { journey }) : await box.call('run_journey', args);
    while (out.running) out = await box.call('wait', { id: out.id });
    if (baseline) await comparison(baseline, out);
    await new Promise(resolve => process.stdout.write(JSON.stringify(out, null, 2) + '\n', resolve));
    process.exit(out.code === 'CHECKPOINT' ? 3 : out.ok === false ? 1 : 0);
  } catch (e) { fail(e.message); }
}
if (testing) {
  const { plan, matrix } = await import('../src/matrix.mjs');
  if (preview && baseline !== undefined) fail('--baseline needs a run, not --plan');
  if (!preview && !command.length) fail('matrix needs --plan or an app command after --');
  if (o.probes.length) spec.probes = o.probes;
  try {
    const out = preview ? plan(spec) : await matrix(o, spec);
    if (baseline !== undefined) await comparison(baseline, out);
    await new Promise(resolve => process.stdout.write(JSON.stringify(out, null, 2) + '\n', resolve));
    process.exit(out.ok === false ? 1 : 0);
  } catch (e) { fail(e.message); }
}
if (!command.length) { console.log(help); process.exit(2); }
if (opening) await live('open_app', { command, env: o.env, tz: o.tz, allow_net: o.allowNet, ...Object.fromEntries(['port', 'ready', 'postgres', 'mysql'].filter((k) => o[k] !== undefined).map((k) => [k, o[k]])), ...(o.start === undefined ? {} : { start: new Date(o.start).toISOString() }) });
if (!o.scenario && fs.existsSync('day365.scenario.mjs')) o.scenario = path.resolve('day365.scenario.mjs');
if (!o.probes.length && !o.scenario) o.probes.push('/');
const tty = process.stderr.isTTY && !json;
o.note = (m) => console.error(`  ${m}`);
if (tty) o.progress = (d, n, date) => process.stderr.write(`\r  day ${String(d).padStart(3)} of ${n}  ${date.toISOString().slice(0, 10)} `);
try {
  const result = await run(o), { year, findings } = result, out = report(result, { ...o, scenario: o.scenario && path.relative(o.cwd, o.scenario) });
  if (tty) process.stderr.write('\r' + ' '.repeat(40) + '\r');
  if (baseline !== undefined) await comparison(baseline, out);
  const broke = !out.ok;
  const blocked = out.blockedHosts;
  if (json) await new Promise(resolve => process.stdout.write(JSON.stringify(out, null, 2) + '\n', resolve));
  else {
    const c = (n, s) => (process.stdout.isTTY ? `\x1b[${n}m${s}\x1b[0m` : s), mark = { break: c(31, 'BREAKS'), warn: c(33, 'WARN  '), info: c(36, 'ASK   ') };
    console.log(`\n  ${year.exited ? year.exited.day : year.days} days in ${(year.realMs / 1000).toFixed(1)} seconds${year.requests ? `, ${year.requests} requests` : ''}, time zone ${year.tz}\n`);
    for (const f of findings) { console.log(`  day ${String(f.day).padStart(3)}  ${f.date}  ${mark[f.level]}  ${f.title}`); if (f.detail) for (const l of f.detail.split('\n').slice(0, 5)) console.log(`                            ${l}`); if (f.where && !f.detail?.includes(f.where)) console.log(`                            at ${f.where}`); }
    if (!findings.length) console.log('  Nothing broke.');
    const first = out.findings.find((f) => f.level === 'break');
    if (first && own.length && command[0] !== process.execPath) console.log(`\n  Check the first one again in less time:\n    ${first.recheck}`);
    if (blocked.length) console.log(`\n  Blocked outside hosts: ${blocked.join(', ')}`);
    if (year.nativeClocks.length) console.log(`\n  Not simulated: these files ask the database for the time, and it answers with today. For PostgreSQL or MySQL, try --postgres or --mysql.\n    ${year.nativeClocks.join('\n    ')}`);
    if (year.tz === 'UTC') console.log('\n  UTC has no daylight saving. Try --tz Europe/Amsterdam or your users\' zone.');
    console.log();
  }
  process.exit(broke ? 1 : 0);
} catch (e) { fail(e.message); }
