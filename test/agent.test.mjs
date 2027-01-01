import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { after, moment, show } from '../src/clock.mjs';
import { scan } from '../src/scan.mjs';

const at = (p) => fileURLToPath(new URL(p, import.meta.url)), bin = at('../bin/day365.mjs'), demo = at('../demo');
const folder = (files) => { const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'd365-agent-'))); for (const [f, t] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true }); fs.writeFileSync(path.join(d, f), t); } return d; };

/** An MCP client of a few lines. */
function client(t) {
  const p = spawn(process.execPath, [bin, 'mcp'], { stdio: ['pipe', 'pipe', 'inherit'] }), open = new Map(), notes = []; let buf = '', id = 0;
  p.stdout.setEncoding('utf8'); p.stdout.on('data', (d) => { buf += d; const l = buf.split('\n'); buf = l.pop(); for (const x of l) { const m = JSON.parse(x); if (m.id === undefined) notes.push(m); else { open.get(m.id)?.(m); open.delete(m.id); } } });
  t.after(() => p.kill());
  const send = (method, params) => new Promise((ok) => { open.set(++id, ok); p.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`); });
  const call = async (name, args, meta) => (await send('tools/call', { name, arguments: args, ...(meta ? { _meta: meta } : {}) })).result;
  return { p, send, call, notes, end: () => new Promise((ok) => { p.on('exit', ok); p.stdin.end(); }) };
}

test('moments: month ends, clock changes and leap days', () => {
  const tz = 'Europe/Amsterdam', now = Date.parse('2027-01-31T12:00:00Z'), is = (ms, text) => assert.equal(show(ms, tz), text);
  is(after(now, '1mo', tz), '2027-02-28T13:00:00+01:00'); is(after(now, '1y', tz), '2028-01-31T13:00:00+01:00'); is(after(now, '90 minutes', tz), '2027-01-31T14:30:00+01:00');
  is(moment('dst', now, tz), '2027-03-28T01:00:00+01:00'); is(moment('leap-day', now, tz), '2028-02-28T23:00:00+01:00');
  is(moment('month-end', now, tz), '2027-01-31T23:00:00+01:00'); is(moment('2027-06-01', now, tz), '2027-06-01T00:00:00+02:00');
  assert.throws(() => moment('dst', now, 'UTC'), /no daylight saving/); assert.throws(() => after(now, 'soon', tz), /not a length of time/);
});

test('reduce isolates a timed failure and verifies it in a fresh app', {timeout: 90000}, async t => {
  const c = client(t);
  const cwd = folder({'app.cjs': `
    let active = false;
    const start = Date.now();
    require('node:http').createServer(async (q,r) => {
      if (q.url === '/setup') {
        let data = '';
        for await (const chunk of q) data += chunk;
        active = JSON.parse(data).required === true;
      }
      r.end(JSON.stringify({ok:!(active && q.url === '/test' && Date.now()-start > 150000)}));
    }).listen(process.env.PORT)`});
  const journey = {start:'2028-01-01', zones:['UTC'], steps:[
    {path:'/noise'}, {path:'/setup',body:{unused:'hidden',required:true}}, {by:'8m'},
    {path:'/test',expect:{'/ok':true}}, {path:'/after'}
  ]};
  const command = [process.execPath,'app.cjs'];
  const result = await c.call('reduce_journey',{cwd,command,journey,wait_seconds:80});
  assert.equal(result.isError, undefined, result.content[0].text);
  const {recipe,runs} = result.structuredContent;
  assert.ok(runs <= 16);
  assert.deepEqual(recipe.keep,[{step:2,omit:[0]},{step:3,minutes:3},{step:4}]);
  assert.doesNotMatch(JSON.stringify(recipe),/hidden|unused/);
  const replay = await c.call('run_journey',{cwd,command,journey,recipe});
  assert.equal(replay.structuredContent.results[0].failedStep,3);
  const plan = await c.call('plan_journey',{journey,recipe});
  assert.equal(plan.structuredContent.requests,2);
  const changed = await c.call('plan_journey',{journey:{...journey,start:'2029-01-01'},recipe});
  assert.match(changed.content[0].text,/RECIPE_MISMATCH/);
  await c.end();
});

test('reducer rejects flaky failures, healthy runs and cancellation', async () => {
  const {reduce} = await import('../src/reduce.mjs');
  const spec = {start:'2028-01-01',zones:['UTC'],steps:[{path:'/'}]};
  const run = async () => ({results:[{ok:true}]});
  let first = true;
  const flaky = async () => {
    if (!first) return run();
    first=false;
    return {results:[{failedStep:1,failure:{status:500,error:'Expected 2xx'}}]};
  };
  assert.equal((await reduce(spec,run)).code,'NO_FAILURE');
  assert.equal((await reduce(spec,flaky)).code,'NOT_REPEATABLE');
  await assert.rejects(reduce(spec,run,2,()=>true),/CANCELLED/);
  await assert.rejects(reduce(spec,run,33),/2 to 32/);
});

test('reduce verifies a single jump and retains split jumps when callbacks depend on them', async () => {
  const {reduce,materialize} = await import('../src/reduce.mjs');
  const spec = {start:'2028-01-01', zones:['UTC'],
    steps:[{path:'/warmup'},{by:'4m'},{path:'/check'},{by:'2m'},{path:'/session'}]};
  const run = split => async ({steps}) => {
    const jumps = steps.filter(x=>x.by).map(x=>parseInt(x.by,10));
    const failed = jumps.reduce((a,b)=>a+b,0) >= 5 && (!split || jumps.length === 2);
    return {results:[failed ? {failedStep:steps.length,failure:{status:503,error:'Expected 2xx'}} : {ok:true}]};
  };
  const joined = await reduce(spec,run(false));
  assert.deepEqual(materialize(spec,joined.recipe).steps,[{by:'5m'},{path:'/session'}]);
  const split = await reduce(spec,run(true));
  assert.equal(materialize(spec,split.recipe).steps.length,3);
  assert.throws(()=>materialize(spec,{...joined.recipe,keep:[{step:2,through:4,minutes:7},{step:5}]}),/INVALID_MINUTES/);
  assert.throws(()=>materialize(spec,{...joined.recipe,keep:[{step:2,through:4,minutes:5},{step:4}]}),/INVALID_STEP/);
  assert.throws(()=>materialize(spec,{...joined.recipe,keep:[{step:2,through:5,minutes:5}]}),/INVALID_RANGE/);
});

for (const name of ['reduce_journey','contrast_journey']) test('MCP cancellation reaches only the active ' + name, async () => {
  const {createHandler} = await import('../src/mcp.mjs');
  let signal;
  const handler = createHandler(() => {}, {call: async (name, args, tell, abort) => {
    signal = abort;
    await new Promise(resolve => signal.addEventListener('abort', resolve));
    return {};
  }});
  const pending = handler({jsonrpc:'2.0',id:7,method:'tools/call',params:{name}});
  const cancel = requestId => handler({jsonrpc:'2.0',method:'notifications/cancelled',params:{requestId}});
  await cancel(8);
  assert.equal(signal.aborted,false);
  await cancel(7);
  assert.equal(signal.aborted,true);
  await pending;
});

test('scan finds every planted time bug, and nothing certain in careful code', () => {
  const found = (d) => scan(d).found.map((f) => `${f.level} ${f.id} ${f.where}`);
  assert.deepEqual(found(demo).slice(0, 5), ['bug month-overflow shop.cjs:6', 'bug timer-overflow shop.cjs:11', 'risk long-timer shop.cjs:17', 'risk cron-dst shop.cjs:21', 'ask expiry shop.cjs:4']);
  const bad = folder({ 'requirements.txt': 'fastapi\npsycopg[binary]\n', 'main.py': 'app = FastAPI()\n', 'a.py': 'START = datetime.now()\ndef f(day=date.today()):\n    return day\nnext = d.replace(month=d.month + 1)\nend = d.replace(year=d.year + 1)\nname = d.strftime("%Y-%V")\n', 'b.ts': "cron.schedule('30 2 * * *', run);\ncron.schedule('0 9 31 * *', run);\n" });
  assert.deepEqual(found(bad), ['bug clock-at-start a.py:2', 'bug month-overflow a.py:4', 'bug leap-day a.py:5', 'bug week-year a.py:6', 'risk clock-at-start a.py:1', 'risk cron-dst b.ts:1', 'risk cron-month-end b.ts:2']);
  assert.equal(scan(bad).start, 'npx day365 --postgres --port 8000 -- uvicorn main:app --port 8000');
  const good = folder({ 'a.js': "setTimeout(poll, 30 * 1000);\nconst now = () => new Date();\ncron.schedule('15 9 * * 1', run);\nd.setMonth(3);\n// d.setMonth(d.getMonth() + 1)\n", 'b.py': 'def f(day=None):\n    day = day or date.today()\n    return d.replace(month=1, day=1), d.strftime("%G-W%V")\n' });
  assert.deepEqual(found(good).filter((f) => !f.startsWith('ask')), []);
});

test('MCP: an agent proves a time bug by travelling to it', { timeout: 120000 }, async (t) => {
  const c = client(t);
  const hi = await c.send('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  assert.equal(hi.result.protocolVersion, '2025-06-18'); assert.equal(hi.result.serverInfo.name, 'day365');
  assert.ok((await c.send('tools/list')).result.tools.every((t) => t.description && t.inputSchema.type === 'object'));
  const opened = (await c.call('open_app', { command: [process.execPath, 'shop.cjs'], cwd: demo, start: '2027-01-31T12:00', tz: 'Europe/Amsterdam' })).structuredContent;
  assert.match(opened.now, /^2027-01-31T12:00/);
  assert.equal((await c.call('request', { path: '/signup', method: 'POST' })).structuredContent.json.id, 1);
  const early = (await c.call('travel', { by: '1mo' })).structuredContent;
  assert.equal(early.arrived, false); assert.equal(early.problems[0].kind, 'timer-overflow'); assert.equal(early.problems[0].where, 'shop.cjs:11'); assert.ok(early.problems[0].hint);
  assert.match((await c.call('travel', { to: 'month-end' })).structuredContent.now, /^2027-01-31T23:00/);
  assert.match((await c.call('travel', { to: '2027-03-01' })).structuredContent.now, /^2027-03-01T00:00/);
  assert.deepEqual((await c.call('request', { path: '/invoices' })).structuredContent.json.invoices, [], 'the planted bug: no invoice for February');
  const stop = (await c.call('travel', { by: '1y', watch: ['/invite'] })).structuredContent;
  assert.equal(stop.arrived, false); assert.equal(stop.problems[0].kind, 'status'); assert.equal(stop.day, 90);
  const back = await c.call('travel', { to: '2027-01-01' });
  assert.equal(back.isError, true); assert.match(back.content[0].text, /cannot go back/);
  assert.match((await c.call('travel', { until: 'x' })).content[0].text, /has no until/);
  const copy = opened.copy; assert.ok(fs.existsSync(copy));
  assert.equal(await c.end(), 0); assert.ok(!fs.existsSync(copy), 'the copy of the app was left behind');
  await assert.rejects(fetch(opened.url), 'the app was left running');
});

test('MCP 2026-07-28: no handshake, and a long run is handed over with wait', { timeout: 120000 }, async (t) => {
  const c = client(t), _meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
  const d = (await c.send('server/discover', { _meta })).result;
  assert.deepEqual(d.supportedVersions, ['2026-07-28']); assert.equal(d.resultType, 'complete'); assert.ok(d.ttlMs && d.cacheScope);
  assert.equal((await c.send('tools/list', { _meta })).result.resultType, 'complete');
  assert.equal((await c.send('tools/list', { _meta: { ..._meta, 'io.modelcontextprotocol/protocolVersion': '2099-01-01' } })).error.code, -32022);
  const start = await c.call('run_year', { command: [process.execPath, 'shop.cjs'], cwd: demo, scenario: 'scenario.mjs', probes: ['/invite'], start: '2027-01-01T13:00', tz: 'Europe/Amsterdam', days: 100, wait_seconds: 0 }, { ..._meta, progressToken: 'p' });
  assert.equal(start.structuredContent.running, true);
  const r = (await c.call('wait', { id: start.structuredContent.id, wait_seconds: 100 }, { ..._meta, progressToken: 'p' })).structuredContent;
  assert.equal(r.ok, false); assert.deepEqual(r.findings.map((f) => f.kind).filter((k) => k !== 'log'), ['timer-overflow', 'promise', 'promise', 'status']);
  for (const f of r.findings) assert.ok(f.hint && f.recheck.includes('--start 2027-01-01T12:00:00.000Z'), JSON.stringify(f));
  assert.match(r.findings.find((f) => f.kind === 'status').recheck, /^npx day365 --days 93 .*--probe \/invite -- /);
  assert.ok(c.notes.some((n) => n.params.progressToken === 'p' && /^day \d+ of 100/.test(n.params.message)));
  await c.end();
});

test('open, travel, request and close from a shell, with cookies on simulated time', { timeout: 60000 }, () => {
  const dir = folder({ 'app.cjs': `require('node:http').createServer((q, r) => {
    if (q.url === '/login') { r.setHeader('set-cookie', 'sid=1; Max-Age=' + 7 * 86400); return r.end('in'); }
    if (q.url === '/crash') throw new Error('boom');
    r.statusCode = q.headers.cookie === 'sid=1' ? 200 : 401; r.end(JSON.stringify({ now: new Date() }));
  }).listen(process.env.PORT);` });
  const day365 = (...a) => { const r = spawnSync(process.execPath, [bin, ...a], { cwd: dir, encoding: 'utf8' }); return r.status ? r.stderr : JSON.parse(r.stdout); };
  assert.match(day365('travel', '1d'), /No app is open in this folder/);
  day365('open', '--ready', '/login', '--start', '2027-01-01', '--', process.execPath, 'app.cjs');
  assert.match(day365('open', '--ready', '/login', '--', process.execPath, 'app.cjs'), /already open/);
  day365('request', '/login'); assert.equal(day365('request', '/').status, 200);
  assert.equal(day365('travel', '6d').arrived, true); assert.equal(day365('request', '/').status, 200);
  day365('travel', '2d'); assert.equal(day365('request', '/').status, 401, 'the session cookie is a week old');
  const crash = day365('request', '/crash'); assert.equal(crash.status, 0);
  assert.match(day365('travel', '1d'), /has stopped/);
  assert.ok(day365('logs', 'boom').log.length); assert.ok(day365('close').closed);
  assert.match(day365('logs'), /No app is open/);
});

test('contrast isolates a repeated assertion failure and keeps ordinary cache expiry informational', { timeout:120000 }, async t => {
  const cmd = [bin,'contrast','contrast.json','--',process.execPath,'contrast.cjs'];
  const bad = spawnSync(process.execPath,cmd,{cwd:demo,encoding:'utf8',timeout:60000});
  assert.equal(bad.status,1,bad.stderr);
  const proof = JSON.parse(bad.stdout);
  assert.equal(proof.code,'REGRESSION');
  assert.equal(proof.firstDifference,3);
  assert.deepEqual(proof.changes[0].fields,['/cached','/id']);
  assert.deepEqual(proof.evidence.map(r=>r.trace[2].field),[undefined,'/id','/id',undefined]);
  assert.ok(!bad.stdout.includes('synthetic'));

  const experiment = JSON.parse(fs.readFileSync(path.join(demo,'contrast.json')));
  const c = client(t);
  const preview = (await c.call('contrast_journey',{experiment})).structuredContent;
  assert.equal(preview.requests,8);
  assert.deepEqual(preview.order,['A','B','B','A']);
  assert.match(preview.schedule[2].B,/03:31:00\+02:00/);
  const args = {experiment,cwd:demo,command:[process.execPath,'contrast.cjs','--fixed'],wait_seconds:0};
  const task = (await c.call('contrast_journey',args)).structuredContent;
  const fixed = (await c.call('wait',{id:task.id,wait_seconds:100})).structuredContent;
  assert.equal(fixed.code,'DIFFERENCE');
  assert.equal(fixed.ok,true);
  assert.deepEqual(fixed.stableInControl,['/cached','/id']);
  assert.deepEqual(fixed.changes[0].fields,['/cached']);
  await c.end();
});

test('contrast rejects confounded trials and invalid interventions', async () => {
  const {planContrast,classify,contrast} = await import('../src/contrast.mjs');
  const spec = JSON.parse(fs.readFileSync(path.join(demo,'contrast.json')));
  for (const patch of [{jump:1},{alternative:'59m'},{alternative:'1mo'},{fields:['/x','/x']},
    {alternative:'371d'},{journey:{...spec.journey,zones:['UTC','Asia/Tokyo']}}])
    assert.throws(()=>planContrast({...spec,...patch}));
  await assert.rejects(contrast({},spec,null,null,()=>true),/CONTRAST_CANCELLED/);
  const plan = planContrast(spec);
  const evaluate = alter => {
    const runs = plan.order.map(arm=>({arm,limited:false,trace:plan.schedule.map(row=>({
      step:row.step,now:row[arm],...(row.observed ? {status:200,values:[false,1]} : {}),
    }))}));
    for (const [i,r] of runs.entries()) alter(r.trace,r,i);
    return classify(plan,runs).code;
  };
  assert.equal(evaluate(()=>{}),'SAME');
  assert.equal(evaluate((t,r,i)=>{if (!i) t[2].values[1]++;}),'UNSTABLE');
  assert.equal(evaluate((t,r)=>{if (r.arm==='B') t[0].values[1]++;}),'PREFIX_MISMATCH');
  assert.equal(evaluate(t=>{t[0].values[0]=undefined;}),'MISSING_BASELINE');
  assert.equal(evaluate(t=>{t[2].values[0]=undefined;}),'MISSING_FIELD');
  assert.equal(evaluate(t=>{t[2].now=plan.schedule[2].A;}),'OVERLAPPING_WINDOWS');
  assert.equal(evaluate((t,r)=>{r.limited=true;}),'INCOMPLETE_CLOCK');
  assert.equal(evaluate(t=>{t[2].error='failed';}),'CONTROL_FAILED');
  assert.equal(evaluate((t,r)=>{if (r.arm==='B') t.splice(1,2,{step:2,error:'stopped'});}),'INCOMPLETE_RUN');
});

test('an app started by a shell is stopped too', { skip: process.platform === 'win32', timeout: 60000 }, async () => {
  const dir = folder({ 'app.cjs': "console.log('PID ' + process.pid); require('node:http').createServer((q, r) => r.end('ok')).listen(process.env.PORT)" });
  const pids = (t) => [...t.matchAll(/PID (\d+)/g)].map((m) => +m[1]), alive = (p) => spawnSync('ps', ['-o', 'stat=', '-p', String(p)], { encoding: 'utf8' }).stdout.trim().replace(/^Z.*/, '') !== '';
  const gone = async (t, when) => { assert.ok(pids(t).length, t); for (let i = 0; i < 100 && pids(t).some(alive); i++) await new Promise((r) => setTimeout(r, 50)); assert.ok(!pids(t).some(alive), `left running after ${when}`); };
  const done = spawnSync(process.execPath, [bin, '--days', '1', '--verbose', '--', 'sh', '-c', 'true && node app.cjs; true'], { cwd: dir, encoding: 'utf8' });
  assert.equal(done.status, 0, done.stderr); await gone(done.stderr, 'a run');
  for (const signal of ['SIGINT', 'SIGKILL']) {
    const p = spawn(process.execPath, [bin, '--verbose', '--', 'sh', '-c', 'true && node app.cjs; true'], { cwd: dir }); let out = '';
    p.stderr.on('data', (d) => { out += d; });
    while (!pids(out).length && p.exitCode === null) await new Promise((r) => setTimeout(r, 20));
    p.kill(signal);
    await gone(out, signal);
  }
});

test('every file names the same version', () => {
  const read = (f) => JSON.parse(fs.readFileSync(at(`../${f}`), 'utf8')), p = read('package.json'), s = read('server.json');
  assert.deepEqual([s.version, s.packages[0].version, read('.claude-plugin/plugin.json').version, s.name], [p.version, p.version, p.version, p.mcpName]);
  assert.ok(s.description.length <= 100);
});

test('source-guided journeys are deterministic, read-only and contract-aware', async t => {
  const {planJourney} = await import('../src/journey.mjs');
  const dir = folder({'rules.js':"cron.schedule('30 2 * * *', run);\nconst ttl = 10;\nthrow Error('must never run');"});
  const args = {dir,probe:'/session',seed:42};
  const a = scan(dir,args).discovery;
  assert.equal(a.scenarios.length,4);
  assert.equal(a.skipped[0].edge,'expiry');
  assert.deepEqual(scan(dir,args).discovery,a);
  assert.notDeepEqual(scan(dir,{...args,seed:43}).discovery.scenarios,a.scenarios);
  for (const {journey,requests} of a.scenarios) {
    assert.equal(planJourney(journey).requests,requests);
    assert.equal(journey.zones[1],'UTC');
    assert.ok(journey.steps.every(s => s.by || (s.path === '/session' && !s.method)));
  }
  assert.throws(()=>scan(dir,{...args,probe:'//host'}),/local/);
  assert.throws(()=>scan(dir,{...args,seed:-1}),/seed/);
  assert.throws(()=>scan(dir,{...args,ttl_minutes:1}),/ttl/);
  assert.deepEqual(scan(folder({'a.js':'const x = 1;'}),args).discovery.scenarios,[]);
  const c = client(t);
  const out = (await c.call('scan',{...args,ttl_minutes:60})).structuredContent.discovery;
  const expiry = out.scenarios.find(s=>s.edge === 'expiry');
  assert.deepEqual(expiry.journey.steps.filter(s=>s.by),[{by:'59m'},{by:'2m'}]);
  const cli = spawnSync(process.execPath,[bin,'scan',dir,'--probe','/session','--ttl-minutes','60','--seed','42'],{encoding:'utf8'});
  assert.deepEqual(JSON.parse(cli.stdout).discovery,out);
  await c.end();
});

test('matrix plans real local transitions, including half hours and absent cases', () => {
  const r = spawnSync(process.execPath, [bin, 'matrix', '--plan', '--year', '2027', '--tz', 'Australia/Lord_Howe', '--tz', 'UTC'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const { runs, skipped } = JSON.parse(r.stdout);
  assert.equal(skipped.length, 4);
  assert.equal(runs.find(x => x.edge === 'clock-forward').boundary, '2027-10-03T02:30:00+11:00');
  assert.equal(runs.find(x => x.edge === 'clock-back').boundary, '2027-04-04T01:30:00+10:30');
});

test('matrix finds a changed field behind HTTP 200 and can retry just that case', async t => {
  const cwd = folder({ 'app.cjs': `require('node:http').createServer((q, r) => {
    const leap = new Date().getDate() === 29;
    r.end(JSON.stringify({ plan: { 'a/b': leap ? 'private' : 'active' }, other: Date.now() }));
  }).listen(process.env.PORT);` });
  const c = client(t);
  const args = { cwd, command: [process.execPath, 'app.cjs'], year: 2028, zones: ['UTC'], cases: ['leap-day','new-year'], stable: ['/plan/a~1b'] };
  const pending = (await c.call('run_matrix', { ...args, wait_seconds: 0 })).structuredContent;
  const out = (await c.call('wait', { id: pending.id })).structuredContent;
  assert.equal(out.failed, 1);
  assert.equal(out.results[1].ok, true);
  assert.match(out.results[0].failures[0].now, /^2028-02-29T00:00:/);
  assert.deepEqual(out.results[0].retry.cases, ['leap-day']);
  assert.ok(!JSON.stringify(out).includes('private'));
  const r = spawnSync(process.execPath, [bin, 'matrix', '--year', '2028', '--tz', 'UTC', '--case', 'leap-day', '--stable', '/plan/a~1b', '--', ...args.command], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 1, r.stderr);
  assert.equal(JSON.parse(r.stdout).failed, 1);
  assert.ok((await c.call('run_matrix', { ...args, stable: ['bad'] })).isError);
  await c.end();
});

test('agent batches share cookies, stop early and bracket the first JSON change', { timeout: 60000 }, async t => {
  const cwd = folder({ 'app.cjs': `let writes = 0;
    require('node:http').createServer((q, r) => {
      if (q.url === '/login') { writes++; r.setHeader('Set-Cookie','session=secret; Max-Age=9000'); }
      r.end(JSON.stringify({ writes, account: { active: !!q.headers.cookie }, note: 'private' }));
    }).listen(process.env.PORT);` });
  const c = client(t);
  const start = { cwd, command: [process.execPath, 'app.cjs'], start: '2028-01-01', tz: 'UTC' };
  await c.call('open_app', start);
  const login = { method: 'POST', path: '/login' };
  assert.ok((await c.call('run_steps', {steps: [login, { path: '/', field: 'bad' }]})).isError);
  const steps = [{ path: '/', field: '/writes', equals: 0 }, login, { by: '1h' }, { path: '/', field: '/account/active', equals: true }];
  const batch = (await c.call('run_steps', { steps })).structuredContent;
  assert.equal(batch.ok, true);
  assert.equal(batch.results.length, 4);
  assert.doesNotMatch(JSON.stringify(batch), /secret|private/);
  const args = { path: '/', field: '/account/active', by: '1d', step: '1h' };
  const id = (await c.call('watch_field', { ...args, wait_seconds: 0 })).structuredContent.id;
  const r = (await c.call('wait', { id })).structuredContent;
  assert.equal(r.samples, 3);
  assert.match(r.lastGood.now, /T02:00/);
  assert.match(r.firstBad.now, /T03:00/);
  assert.equal(r.firstBad.error, 'Changed JSON value');
  assert.ok((await c.call('watch_field', { ...args, step: '1mo' })).isError);
  assert.ok((await c.call('watch_field', { ...args, by: '1y' })).isError);
  const failed = (await c.call('run_steps', { steps: [steps[3], login] })).structuredContent;
  assert.equal(failed.failedStep, 1);
  assert.equal((await c.call('request', { path: '/' })).structuredContent.json.writes, 1);
  const clean = (await c.call('watch_field', { ...args, by: '90m' })).structuredContent;
  assert.equal(clean.ok, true);
  assert.equal(clean.samples, 3);
  await c.end();
});

test('diff gates new and earlier failures, keeps known failures and refuses coverage gaps', async t => {
  const { compare } = await import('../src/compare.mjs');
  const issue = { kind: 'status', title: 'GET / answers 500 instead of 200 (3 of 10 days)', level: 'break', day: 7, detail: 'private' };
  const before = { ok: false, tz: 'UTC', days: 10, scope: { start: '2028-01-01', days: 10 }, findings: [issue] };
  const earlier = { ...before, findings: [{ ...issue, day: 2, title: 'GET / answers 500 instead of 200 (and never recovers)' }] };
  const clean = { ...before, ok: true, findings: [] };
  assert.equal(compare(before, before).ok, true);
  assert.equal(compare(before, before).currentOk, false);
  assert.equal(compare(before, clean).gone.length, 1);
  assert.equal(compare(clean, before).added.length, 1);
  assert.equal(compare(earlier, before).later.length, 1);
  assert.equal(compare({ ...before, findings: [{ ...issue, level: 'warn' }] }, before).escalated.length, 1);
  const partial = compare(before, { ...clean, days: 5 });
  assert.equal(partial.comparable, false);
  assert.equal(partial.gone.length, 0);
  assert.equal(partial.unverified.length, 1);
  assert.equal(compare(before, { ...clean, tz: 'Europe/Amsterdam' }).ok, false);
  const cwd = folder({ a: JSON.stringify(before), b: JSON.stringify(earlier), c: JSON.stringify({ ...clean, days: 5 }) });
  const diff = (file) => spawnSync(process.execPath, [bin, 'diff', 'a', file], { cwd, encoding: 'utf8' });
  assert.equal(diff('a').status, 0);
  assert.equal(diff('b').status, 1);
  assert.equal(diff('c').status, 2);
  const c = client(t);
  const r = (await c.call('compare_reports', {before: path.join(cwd, 'a'), after: path.join(cwd, 'b')})).structuredContent;
  assert.equal(r.earlier[0].wasDay, 7);
  assert.equal(r.earlier[0].day, 2);
  assert.doesNotMatch(JSON.stringify(r), /private/);
  await c.end();
});

test('matrix coverage refuses false fixes when a sample disappears or a check cannot run', async t => {
  const {compare} = await import('../src/compare.mjs');
  const {plan} = await import('../src/matrix.mjs');
  const fixture = plan({year:2028,zones:['Australia/Lord_Howe'],cases:['clock-back']}).runs[0];
  const paths = ['/account','/other'];
  const samples = [fixture.start,fixture.boundary,fixture.end].flatMap(now=>paths.map(path=>({path,now,status:200})));
  const clean = {year:2028,total:1,failed:0,ok:true,checks:{paths,fields:['/id','/active']},skipped:[],
    results:[{...fixture,samples,failures:[],ok:true,blockedHosts:[],databaseClockFiles:[]}]};
  const failure = (index, status) => {
    const r = structuredClone(clean), row = r.results[0], s = row.samples[index];
    r.failed = 1;
    row.ok = r.ok = false;
    s.status = status;
    row.failures.push({now:s.now,path:s.path,...(status === 200 ?
      {field:'/id',error:'Changed since first sample'} : {status,error:'Expected 2xx'})});
    return r;
  };
  const broken = failure(2,200);
  const partial = structuredClone(clean);
  partial.results[0].samples.splice(2,1);
  const lost = compare(broken,partial);
  assert.equal(lost.comparable,false);
  assert.equal(lost.gone.length,0);
  assert.equal(lost.unverified.length,1);
  assert.deepEqual(lost.matrixCoverage.after.gaps,[{row:0,probe:0,phase:'boundary',code:'MISSING'}]);
  const duplicate = structuredClone(clean);
  duplicate.results[0].samples[2] = samples[0];
  assert.equal(compare(broken,duplicate).ok,false);
  const stopped = structuredClone(clean);
  stopped.failed = 1;
  stopped.ok = stopped.results[0].ok = false;
  stopped.results[0].samples.length = 2;
  stopped.results[0].failures.push({now:fixture.start,error:'App stopped'});
  assert.equal(compare(broken,stopped).comparable,false);
  assert.equal(compare(stopped,clean).gone.length,1);
  const reordered = structuredClone(clean);
  reordered.results[0].samples.reverse();
  assert.equal(compare(broken,reordered).comparable,false);
  const healthy = compare(broken,clean);
  assert.equal(healthy.gone.length,1);
  assert.equal(healthy.matrixCoverage.after.comparisons,8);
  assert.equal(healthy.ok,true);
  const masked = compare(broken,failure(0,503));
  assert.equal(masked.added.length,1);
  assert.equal(masked.gone.length,0);
  assert.equal(masked.unverified.length,1);
  assert.equal(masked.matrixCoverage.after.comparisons,4);
  assert.equal(compare(broken,failure(2,503)).unverified.length,1);
  assert.equal(compare(broken,failure(3,503)).gone.length,1);
  assert.equal(compare(failure(0,503),clean).gone.length,1);
  const missing = failure(0,200);
  missing.results[0].failures[0].error = 'Missing JSON field';
  assert.equal(compare(broken,missing).unverified.length,1);
  const invalid = structuredClone(clean);
  invalid.results[0].samples[0].status = 500;
  assert.equal(compare(broken,invalid).comparable,false);
  const dir = folder({before:JSON.stringify(broken),after:JSON.stringify(partial)});
  const diff = spawnSync(process.execPath,[bin,'diff','before','after'],{cwd:dir,encoding:'utf8'});
  assert.equal(diff.status,2,diff.stderr);
  const c = client(t);
  const result = await c.call('compare_reports',{before:path.join(dir,'before'),after:path.join(dir,'after')});
  assert.deepEqual(result.structuredContent,JSON.parse(diff.stdout));
  await c.end();
});

test('matrix compares on the fly and rejects dropped checks', async t => {
  const cwd = folder({ 'app.cjs': `require('node:http').createServer((q,r) => r.end('{"ok":true}')).listen(process.env.PORT)` });
  const args = ['matrix','--year','2028','--case','leap-day','--tz','UTC','--stable','/ok'];
  const run = (...extra) => spawnSync(process.execPath, [bin,...args,...extra,'--',process.execPath,'app.cjs'], { cwd, encoding:'utf8' });
  const first = run();
  assert.equal(first.status, 0, first.stderr);
  fs.writeFileSync(path.join(cwd,'base.json'),first.stdout);
  const second = run('--baseline','base.json');
  assert.equal(second.status, 0, second.stderr);
  assert.equal(JSON.parse(second.stdout).comparable, true);
  const c = client(t);
  const r = (await c.call('run_matrix', {cwd, command:[process.execPath,'app.cjs'], zones:['UTC'], cases:['leap-day'], year:2028, baseline:'base.json'})).structuredContent;
  assert.equal(r.comparable, false);
  await c.end();
});

test('journey plans and replays authenticated checks, isolating a time-zone failure', { timeout: 60000 }, async t => {
  const cwd = folder({ 'app.cjs': `let count = 0;
    require('node:http').createServer((q, r) => {
      if (q.url === '/') return r.end('ready');
      if (q.url.startsWith('/login')) {
        r.setHeader('Set-Cookie','session=secret; Max-Age=7200');
        return r.end(JSON.stringify({ old: !!q.headers.cookie }));
      }
      const wrong = process.env.TZ === 'Europe/Amsterdam' && new Date().getDate() === 29;
      r.end(JSON.stringify({ active: !!q.headers.cookie, count: ++count, id: wrong ? 'changed' : 'private', extra: null }));
    }).listen(process.env.PORT);` });
  const journey = {
    start: '2028-02-28T23:30', zones: ['Europe/Amsterdam','UTC'],
    steps: [
      { path: '/login?token=redacted', method: 'POST', body: { pin: 'sensitive' }, expect: { '/old': false } },
      { path: '/account', expect: { '/active': true, '/count': 1, '/extra': null }, stable: ['/id'] },
      { by: '1h' },
      { path: '/account', expect: { '/active': true, '/count': 2 }, stable: ['/id'] },
    ],
  };
  const c = client(t);
  const plan = (await c.call('plan_journey', { journey })).structuredContent;
  assert.equal(plan.requests, 6);
  assert.equal(plan.plans[0].schedule[2].now, '2028-02-29T00:30:00+01:00');
  assert.doesNotMatch(JSON.stringify(plan), /redacted|sensitive/);
  const args = { journey, cwd, command: [process.execPath, 'app.cjs'] };
  const start = (await c.call('run_journey', { ...args, wait_seconds: 0 })).structuredContent;
  const out = (await c.call('wait', { id: start.id })).structuredContent;
  assert.deepEqual(out.retryZones, ['Europe/Amsterdam']);
  assert.equal(out.results[0].failedStep, 4);
  assert.equal(out.results[0].failure.field, '/id');
  assert.equal(out.results[1].completed, 4);
  assert.doesNotMatch(JSON.stringify(out), /private|secret|sensitive|redacted/);
  fs.writeFileSync(path.join(cwd, 'flow.json'), JSON.stringify(journey));
  const result = spawnSync(process.execPath, [bin,'journey','flow.json','--',...args.command], { cwd, encoding:'utf8' });
  assert.equal(result.status, 1, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).retryZones, out.retryZones);
  await c.end();
});

test('journey rejects invalid schedules before any app starts', async () => {
  const { planJourney } = await import('../src/journey.mjs');
  const spec = { start: '2027-03-28T02:30', zones: ['UTC','Europe/Amsterdam'], steps: [{ path: '/' }] };
  assert.throws(() => planJourney(spec), /does not exist/);
  assert.throws(() => planJourney({ ...spec, start: '2027-02-29' }), /valid start/);
  assert.throws(() => planJourney({ ...spec, steps: [{ path: '/', stable: ['/x'] }] }), /Repeat/);
  assert.throws(() => planJourney({ ...spec, steps: [{ path: '/', expect: { broken: true } }] }), /pointers/);
  assert.throws(() => planJourney({ ...spec, command: ['node'] }), /only/);
});

test('journey plans preserve ms, reject missing wall times and expose offset changes', async () => {
  const { planJourney } = await import('../src/journey.mjs');
  const plan = to => planJourney({ start:'2028-01-31T12:00:00.789', zones:['Europe/Amsterdam'],
    steps:[{path:'/login',method:'POST'}, {by:'1mo'}, {to}] });
  assert.throws(() => plan('2029-02-29'), /does not exist/);
  assert.throws(() => plan('2028-03-26T02:30'), /does not exist/);
  const p = plan('2028-03-26T03:30');
  assert.deepEqual(p.writes, [1]);
  assert.equal(p.plans[0].schedule[1].now, '2028-02-29T12:00:00.789+01:00');
  assert.equal(p.plans[0].schedule[2].offsetChangeMinutes, 60);
});

test('journey evidence gates changed coverage, early stops and fixes across worktrees', async t => {
  const c = client(t);
  const app = (skew, increment) => folder({'app.cjs': `
    let n=0;
    require('node:http').createServer((q,r)=>r.end(JSON.stringify({
      clock:Date.now()+${skew}, count:n+=${increment}
    }))).listen(process.env.PORT)`});
  const check = {path:'/status?synthetic=hidden', clock:{'/clock':5000}, delta:{'/count':{min:1,max:1}}};
  const journey = {start:'2028-02-28', zones:['UTC'], steps:[check,{by:'1d'},check]};
  const run = async (cwd, extra={}) => (await c.call('run_journey',
    {cwd, journey, command:[process.execPath,'app.cjs'], ...extra})).structuredContent;
  const bad = await run(app(0,2)), goodDir = app(0,1), good = await run(goodDir);
  const skew = await run(app(-86400000,1));
  assert.equal(bad.results[0].failure.code,'DELTA_RANGE');
  assert.equal(skew.results[0].failure.code,'CLOCK_SKEW');
  assert.equal(good.ok,true);
  assert.doesNotMatch(JSON.stringify(bad),/hidden/);
  const {compare} = await import('../src/compare.mjs');
  assert.equal(compare(bad,good).gone.length,1);
  assert.equal(compare(good,bad).added.length,1);
  assert.equal(compare(bad,skew).unverified.length,1);
  assert.equal(compare(bad,skew).comparable,false);
  const changed = await run(goodDir,{journey:{...journey, steps:[check,{by:'2d'},check]}});
  assert.equal(compare(bad,changed).comparable,false);
  fs.writeFileSync(path.join(goodDir,'bad.json'),JSON.stringify(bad));
  assert.equal((await run(goodDir,{baseline:'bad.json'})).gone.length,1);
  good.results[0].trace.pop();
  assert.throws(()=>compare(bad,good),/evidence/);
  await c.end();
});

test('ledger keeps committed time across a migration, rollback, reopen and DST', {
  skip: Number(process.versions.node.split('.')[0]) < 22, timeout: 60000,
}, () => {
  const result = spawnSync(process.execPath, [bin,'journey','ledger.json','--',process.execPath,'ledger.mjs'],
    {cwd:demo, encoding:'utf8'});
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report.results.map(r => r.completed), [3,3]);
});

test('reject invalid clock and delta contracts before writes', async () => {
  const {planJourney} = await import('../src/journey.mjs');
  const spec = {start:'2028-01-01',zones:['UTC']};
  for (const invalid of [{clock:{'/at':-1}}, {delta:{'/x':{min:2,max:1}}},
      {delta:{'/x':{max:2}}}, {delta:{'/x':{minimum:2}}}])
    assert.throws(() => planJourney({...spec,steps:[{path:'/write',body:{}},{path:'/',...invalid}]}), /clock|delta/);
});

test('checkpoint resumes only pending zones and retains earlier failures across copies', {timeout:60000}, async t => {
  const app = `require('node:http').createServer((q,r) => {
    if (q.url === '/write' && process.env.TZ === 'UTC') r.statusCode = 409;
    r.end('{}');
  }).listen(process.env.PORT);`;
  const journey = { start:'2028-01-01', zones:['UTC','Europe/Amsterdam','America/New_York'],
    steps:[{path:'/write',method:'POST',body:{value:'synthetic-input'}}] };
  const files = {'app.cjs':app,'flow.json':JSON.stringify(journey)};
  const first = folder(files), second = folder(files);
  const command = [process.execPath,'app.cjs'];
  const cli = (cwd,...flags) => spawnSync(process.execPath,
    [bin,'journey','flow.json',...flags,'--',...command],{cwd,encoding:'utf8'});
  const start = cli(first,'--max-zones','1');
  assert.equal(start.status,3,start.stderr);
  const partial = JSON.parse(start.stdout);
  assert.equal(partial.ok,false);
  assert.equal(partial.code,'CHECKPOINT');
  assert.deepEqual(partial.retryZones,['UTC']);
  assert.deepEqual(partial.pendingZones,journey.zones.slice(1));
  assert.doesNotMatch(start.stdout,/synthetic-input/);
  const save = data => fs.writeFileSync(path.join(second,'part.json'),JSON.stringify(data));
  save(partial);
  const c = client(t);
  const args = {command,journey,cwd:second,resume:'part.json',max_zones:1};
  const middle = await c.call('run_journey',args,{progressToken:'checkpoint'});
  assert.equal(middle.isError,undefined,middle.content[0].text);
  assert.deepEqual(c.notes.filter(n=>n.params.progressToken==='checkpoint' && n.params.message.startsWith('Starting '))
    .map(n=>n.params.message),['Starting Europe/Amsterdam']);
  const next = middle.structuredContent;
  assert.deepEqual(next.pendingZones,['America/New_York']);
  save(next);
  const end = cli(second,'--resume','part.json');
  assert.equal(end.status,1,end.stderr);
  const report = JSON.parse(end.stdout);
  assert.deepEqual(report.resumedZones,journey.zones.slice(0,2));
  assert.deepEqual(report.results.map(r=>r.ok),[false,true,true]);
  const {compare} = await import('../src/compare.mjs');
  for (const data of [partial,report]) assert.throws(()=>compare(data,data),/FRESH_JOURNEY_REQUIRED/);
  const changed = await c.call('run_journey',{...args,journey:{...journey,start:'2028-01-02'}});
  assert.match(changed.content[0].text,/CHECKPOINT_MISMATCH/);
  save({...partial,pendingZones:[]});
  assert.match(cli(second,'--resume','part.json').stderr,/CHECKPOINT_CORRUPT/);
  assert.match(cli(second,'--max-zones','0').stderr,/INVALID_ZONE_LIMIT/);
  assert.match(cli(second,'--resume','missing.json').stderr,/CHECKPOINT_UNREADABLE/);
  await c.end();
});
