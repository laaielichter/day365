import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { run } from '../src/index.mjs';

const apps = fileURLToPath(new URL('./apps/py', import.meta.url));
const python = [process.env.DAY365_TEST_PYTHON, 'python3', 'python'].filter(Boolean).find((p) => spawnSync(p, ['-c', 'import sys; sys.exit(sys.version_info < (3, 9))']).status === 0);
const has = (m) => python && spawnSync(python, ['-c', `import ${m}`]).status === 0;
if (process.env.CI) assert.ok(has('apscheduler, schedule'), 'CI must run the Python tests');
const base = { cwd: apps, tz: 'Europe/Amsterdam', start: Date.parse('2027-01-01T12:00:00Z') };
const skip = python ? false : 'no Python 3.9 or newer';
const last = async (opt, url = '/') => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'd365-py-')), f = path.join(dir, 's.mjs'), out = path.join(dir, 'out');
  fs.writeFileSync(f, `import fs from 'node:fs'; export async function finish({ request, control }) { if (!control) fs.writeFileSync(process.env.D365_OUT, (await request('GET', process.env.D365_URL)).text); }`);
  Object.assign(process.env, { D365_OUT: out, D365_URL: url });
  const r = await run({ ...base, ...opt, scenario: f });
  return { ...r, text: fs.existsSync(out) ? fs.readFileSync(out, 'utf8') : '' };
};

test('Python: a healthy app gets no findings, and every clock agrees', { skip, timeout: 120000 }, async () => {
  const r = await last({ command: [python, 'healthy.py'], days: 60, probes: ['/'] });
  assert.deepEqual(r.findings, []);
  assert.deepEqual(r.year.events.filter((e) => e.type === 'impatient'), [], 'the clock gave up waiting for something');
  const s = JSON.parse(r.text), end = base.start + 60 * 864e5;
  assert.equal(s.late + s.alate, 0, 'a timeout fired while real work was still running');
  assert.ok(s.hours >= 1439 && s.slept >= 59 && s.aslept >= 119 && s.queued >= 119, r.text);
  for (const k of ['days', 'mono', 'perf']) assert.ok(Math.abs(s[k] - 60) < 0.01, `${k} ${s[k]}`);
  assert.ok(Math.abs(s.now * 1000 - end) < 60000 && Math.abs(Date.parse(s.utc) - end) < 60000, r.text);
  if (process.platform !== 'win32') assert.match(s.local, /^2027-03-02T13:00/);
  assert.equal(s.today, '2027-03-02'); assert.equal(s.same, true);
  assert.match(s.sql[0], /^2027-03-02 12:0/); assert.match(s.sql[1], /^2027-03-02 12:0/); assert.equal(s.sql[2], '2027-03-03'); assert.equal(s.sql[4], '2027-03-03');
  assert.ok(Math.abs(+s.sql[3] - s.now) < 60); assert.ok(s.child < 60, `a child process was ${s.child} seconds off`);
  assert.ok(Math.abs(s.ages[0] - 3) < 0.01, `file age was ${s.ages} days`);
  assert.deepEqual(r.year.nativeClocks, []);
});

test('Python: a 02:30 job is reported at daylight saving, other jobs are not', { skip: skip || (has('apscheduler, schedule') ? false : 'pip install apscheduler schedule') }, async () => {
  const r = await run({ ...base, start: Date.parse('2027-09-15T12:00:00Z'), command: [python, 'jobs.py'], days: 60, probes: ['/'] });
  assert.equal(r.findings.length, 1, JSON.stringify(r.findings));
  assert.match(r.findings[0].title, /hour='2', minute='30'.* ran 2 times on 2027-10-31/);
  assert.equal(r.year.events.filter((e) => e.type === 'job').length, 4);
});

test('Python: a dying thread and an expired key are found on the right day', { skip }, async () => {
  const r = await run({ ...base, command: [python, 'broken.py'], days: 30, probes: ['/'] });
  const crash = r.findings.find((f) => f.kind === 'crash'), status = r.findings.find((f) => f.kind === 'status');
  assert.match(crash?.title ?? '', /ValueError: licence ran out .*thread licence/); assert.equal(crash.day, 10);
  assert.match(status?.title ?? '', /500 instead of 200/); assert.ok(status.day >= 20 && status.day <= 21);
  assert.ok(!r.findings.some((f) => f.kind === 'log' && /File "|raise /.test(f.title)), JSON.stringify(r.findings));
});

for (const [url, host] of [['/out','destination.invalid'], ['/via-proxy','proxy.invalid']]) {
  test(`Python: nothing reaches the internet through ${host}`, { skip }, async () => {
    const proxy = 'http://inherited.invalid:8080';
    const env = { http_proxy:proxy, HTTP_PROXY:proxy, NO_PROXY:'', no_proxy:'' };
    const r = await last({ command:[python, 'broken.py'], days:1, env }, url);
    assert.match(r.text, /blocked by day365/);
    assert.deepEqual(r.year.events.filter(e => e.type === 'blocked').map(e => e.host), [host]);
  });
}

test('an app without a clock is refused, not called healthy', { skip }, async () => {
  await assert.rejects(run({ ...base, command: [python, '-I', 'broken.py'], days: 1 }), /could not give it a clock/);
});

test('Python matrix sees the same local date through both clock changes', { skip: skip || process.platform === 'win32' }, async () => {
  const { matrix } = await import('../src/matrix.mjs');
  const result = await matrix({ ...base, command: [python, 'healthy.py'] }, {
    zones: [base.tz], cases: ['clock-forward', 'clock-back'], year: 2028, stable: ['/today'],
  });
  assert.equal(result.total, 2);
  assert.ok(result.ok, JSON.stringify(result));
});

test('Python journey checks multiple fields across the spring clock change', { skip: skip || process.platform === 'win32' }, async () => {
  const { Toolbox } = await import('../src/tools.mjs');
  const box = new Toolbox();
  const day = { path: '/', expect: { '/today': '2028-03-26', '/datetimeToday':'2028-03-26', '/subclassToday':'2028-03-26', '/subclassPreserved':true, '/same': true }, stable: ['/today'] };
  const out = await box.call('run_journey', { cwd: apps, command: [python, 'healthy.py'],
    journey: { start: '2028-03-26T01:30', zones: [base.tz], steps: [day, { by: '1h' }, day] } });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.match(out.results[0].now, /T03:30:..\+02:00/);
});

test('Python date.today agrees with datetime and subclasses across leap midnight', {skip:skip || process.platform === 'win32'}, async () => {
  const { Toolbox } = await import('../src/tools.mjs');
  const read = date => ({path:'/', expect:{'/today':date,'/datetimeToday':date,
    '/subclassToday':date,'/subclassPreserved':true}});
  const out = await new Toolbox().call('run_journey', { cwd:apps, command:[python,'healthy.py'],
    journey:{ start:'2028-02-28T23:30', zones:['Asia/Kathmandu'], steps:[
      read('2028-02-28'),{by:'1h'},read('2028-02-29')
    ] } });
  assert.equal(out.ok,true,JSON.stringify(out));
});
