import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { run } from '../src/index.mjs';

const root = fileURLToPath(new URL('..', import.meta.url)), apps = path.join(root, 'test/apps');
const base = { cwd: apps, tz: 'Europe/Amsterdam', start: Date.parse('2027-01-01T12:00:00Z') };
const scenario = (code) => { const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'd365-test-')), 's.mjs'); fs.writeFileSync(f, code); return f; };
const node = (f) => [process.execPath, f];
const keep = (url) => scenario(`import fs from 'node:fs'; export async function finish({ request, control }) { if (!control) fs.writeFileSync(process.env.D365_OUT, (await request('GET', '${url}')).text); }`);
const out = () => { process.env.D365_OUT = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'd365-out-')), 'o'); return () => fs.readFileSync(process.env.D365_OUT, 'utf8'); };

test('a healthy app gets no findings, and every clock agrees', async () => {
  const read = out();
  const r = await run({ ...base, command: node('healthy.mjs'), days: 100, probes: ['/'], scenario: keep('/') });
  assert.deepEqual(r.findings, []);
  const s = JSON.parse(read());
  assert.equal(s.late, 0, 'a timeout fired while real work was still running');
  assert.ok(s.hours >= 2399 && s.hours <= 2400, `${s.hours} hours`); assert.ok(s.slept >= 99 && s.slept <= 100);
  assert.ok(Math.abs(s.now - (base.start + 100 * 864e5)) < 120000);
  assert.ok(s.perf > 99 * 864e5 && s.up > 99 * 86400 && s.hr > 99 * 864e5);
  assert.equal(s.str, 'string'); assert.equal(s.inst, true);
});

test('monotonic samples never reverse and async cancellation wins at a shared deadline', async () => {
  const read = out();
  await run({ ...base, command: node('precision.cjs'), days: 1, control: false, scenario: keep('/') });
  assert.deepEqual(JSON.parse(read()), { order: ['first', 'tick', 'promise'], backwards: 0 });
});

test('daylight saving: a 02:30 job is reported, a 12:00 job is not', async () => {
  const read = out();
  const r = await run({ ...base, command: node('misc.cjs'), days: 365, probes: ['/'], scenario: keep('/') });
  const jobs = r.findings.filter((f) => f.kind === 'job');
  assert.ok(jobs.some((f) => f.title.includes('30 2 * * *') && f.title.includes('2027-03-28')), JSON.stringify(r.findings));
  assert.ok(!jobs.some((f) => /0 12|0 5/.test(f.title)), JSON.stringify(jobs));
  const s = JSON.parse(read());
  assert.equal(s.croner, 365);
  assert.ok(Math.abs(s.ages - 3) < 0.01, `file age was ${s.ages} days`);
});

test('a file written by the last timer keeps its timestamp after the final jump', async () => {
  const read = out();
  await run({ ...base, command: node('file-age.cjs'), days: 1, control:false, scenario:keep('/') });
  const result = JSON.parse(read());
  for (const key of ['mtime','copy','log','direct'])
    assert.ok(Math.abs(result[key]-result.written) < 1000, JSON.stringify(result));
  assert.equal(result.changed,946684800000);
  assert.equal(result.date,Math.trunc(result.mtime));
});

test('SQLite and started programs see the simulated date', { skip: Number(process.versions.node.split('.')[0]) < 22 ? 'needs node:sqlite' : false }, async () => {
  const read = out();
  const r = await run({ ...base, command: node('sqlite.mjs'), days: 60, probes: ['/'], scenario: keep('/') });
  assert.deepEqual(r.findings, []);
  const s = JSON.parse(read());
  assert.match(s.sql.at, /^2027-03-02 12:0/); assert.match(s.sql.b, /^2027-03-02 12:0/); assert.equal(s.sql.c, '2027-03-03'); assert.equal(s.sql.e, '2027-03-03'); assert.equal(s.sql.t, 'integer');
  assert.ok(Math.abs(s.sync) < 60000 && Math.abs(s.async) < 60000, `a child process was ${s.sync} and ${s.async} ms off`);
});

test('nothing reaches the internet unless allowed', async () => {
  const read = out();
  const r = await run({ ...base, command: node('misc.cjs'), days: 1, scenario: keep('/out') });
  assert.notEqual(read(), 'reached');
  assert.ok(r.year.events.some((e) => e.type === 'blocked' || /ENOTFOUND|EAI_AGAIN/.test(read())) || /ENOTFOUND|EAI_AGAIN|ECONNREFUSED/.test(read()));
});

test('a crash on day 10 is found on day 10', async () => {
  const r = await run({ ...base, command: node('crash.cjs'), days: 30, probes: ['/'] });
  const c = r.findings.find((f) => f.kind === 'crash');
  assert.match(c.title, /licence ran out/); assert.ok(c.day >= 9 && c.day <= 10);
  assert.ok(r.findings.some((f) => f.kind === 'exit'));
});

test('the real folder is not touched', async () => {
  await run({ ...base, command: node('misc.cjs'), days: 9, probes: ['/'] });
  assert.equal(fs.existsSync(path.join(apps, 'note.txt')), false);
});

test('the demo finds all four planted bugs, the same way twice', () => {
  const go = () => { const p = spawnSync(process.execPath, [path.join(root, 'bin/day365.mjs'), 'demo', '--json'], { encoding: 'utf8' }); assert.equal(p.status, 1, p.stderr); return JSON.parse(p.stdout).findings.map((f) => `${f.day} ${f.kind} ${f.title}`); };
  const a = go(); assert.deepEqual(go(), a);
  for (const k of ['timer-overflow', 'promise: billed', 'promise: report', 'status']) assert.ok(a.some((x) => k.split(': ').every((w) => x.includes(w))), `${k} missing in ${a}`);
});

test('resource growth separates matching load from time and refuses a partial control', async () => {
  const {analyse} = await import('../src/detect.mjs');
  const sample = rate => ({
    start:Date.UTC(2028,0,1), days:24, requests:25, events:[], logs:[], promises:[],
    stats:Array.from({length:25}, (_,day)=>({day,heap:1e6+day*rate*500000,timers:5+day*rate*5})),
    files:Array.from({length:25}, (_,day)=>({day,sizes:{'log1.txt':day*rate*100000}})),
    probes:Array.from({length:25}, (_,day)=>({day,path:'/status',status:200,ms:day<12?5:5+rate*100})),
  });
  const kinds = (year,control) => analyse(year,control).map(f=>f.kind).sort();
  const all = ['disk','memory','slow','timers'];
  assert.deepEqual(kinds(sample(1), sample(0)),all);
  assert.deepEqual(kinds(sample(1), sample(1)),[]);
  assert.deepEqual(kinds(sample(0), sample(0)),[]);
  assert.deepEqual(kinds(sample(3), sample(1)),all);
  assert.deepEqual(kinds(sample(1), null),all);
  assert.deepEqual(kinds(sample(1), {...sample(1),requests:24}),all);
  assert.deepEqual(kinds(sample(1), {...sample(1),routeDigest:'changed'}),all);
  assert.deepEqual(kinds(sample(1), {...sample(1),exited:{day:24}}),all);
});

test('--days needs a positive whole number', () => {
  const days = (n) => spawnSync(process.execPath, [path.join(root, 'bin/day365.mjs'), '--days', n, '--help'], { encoding: 'utf8' });
  for (const n of ['1.5', '-3', '0', 'Infinity', 'abc']) {
    const p = days(n);
    assert.equal(p.status, 2, n);
    assert.match(p.stderr, /--days must be a positive whole number/);
  }
  assert.equal(days('1').status, 0);
});

test('a clear message when the app never answers', () => {
  const p = spawnSync(process.execPath, [path.join(root, 'bin/day365.mjs'), '--', process.execPath, '-e', 'process.exit(3)'], { encoding: 'utf8', cwd: apps });
  assert.equal(p.status, 2); assert.match(p.stderr, /did not answer on port/);
});

test('invalid --port values fail with exit code 2 and a clear message', () => {
  for (const bad of ['abc', '0', '-1', '65536', '3000.5', '']) {
    const p = spawnSync(process.execPath, [path.join(root, 'bin/day365.mjs'), '--port', bad, '--', process.execPath, '-e', 'process.exit(0)'], { encoding: 'utf8', cwd: apps });
    assert.equal(p.status, 2, `expected exit 2 for --port ${JSON.stringify(bad)}, got ${p.status}`);
    assert.match(p.stderr, /--port must be a whole number from 1 to 65535/);
  }
});

test('valid --port boundary values are accepted', () => {
  for (const good of ['1', '3000', '65535']) {
    const p = spawnSync(process.execPath, [path.join(root, 'bin/day365.mjs'), '--port', good, '--help'], { encoding: 'utf8', cwd: apps });
    assert.equal(p.status, 0, `expected exit 0 for --port ${good}, got ${p.status}: ${p.stderr}`);
    assert.match(p.stdout, /--port <n>.*1–65535/);
  }
});
