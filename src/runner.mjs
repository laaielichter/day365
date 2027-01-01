import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startDatabase } from './database/index.mjs';

const DAY = 864e5;
const PRELOAD = fileURLToPath(new URL('./preload.cjs', import.meta.url));
const PYTHON = fileURLToPath(new URL('./python', import.meta.url)); // Python runs the sitecustomize.py in here

/** Copy the project so a simulated year never touches the real data. node_modules and Python environments are linked. */
export function sandbox(cwd) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'day365-')));
  const envs = [];
  fs.cpSync(cwd, dir, { recursive: true, verbatimSymlinks: true, filter: (s) => {
    const r = path.relative(cwd, s);
    if (r && fs.existsSync(path.join(s, 'pyvenv.cfg'))) { envs.push(r); return false; }
    return r !== 'node_modules' && r !== '.git' && path.basename(s) !== '__pycache__';
  } });
  for (const r of envs) fs.symlinkSync(fs.realpathSync(path.join(cwd, r)), path.join(dir, r), 'junction');
  // Link the nearest node_modules, which may sit higher up in a monorepo.
  for (let d = path.resolve(cwd); ; d = path.dirname(d)) {
    const nm = path.join(d, 'node_modules');
    if (fs.existsSync(nm)) { fs.symlinkSync(fs.realpathSync(nm), path.join(dir, 'node_modules'), 'junction'); break; }
    if (d === path.dirname(d)) break;
  }
  return dir;
}

const freePort = () => new Promise((ok, no) => { const s = net.createServer(); s.on('error', no); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port)); }); });

function requester(port) {
  const agent = new http.Agent({ keepAlive: false });
  return (method, url, { body, headers = {}, timeout = 15000 } = {}) => new Promise((ok) => {
    const t = process.hrtime.bigint();
    const ms = () => Number(process.hrtime.bigint() - t) / 1e6;
    const data = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
    const h = { ...(data !== undefined && typeof body !== 'string' ? { 'content-type': 'application/json' } : {}), ...(data !== undefined ? { 'content-length': Buffer.byteLength(data) } : {}), ...headers };
    const r = http.request({ host: '127.0.0.1', port, method, path: url, headers: h, agent, timeout }, (x) => {
      let d = ''; x.setEncoding('utf8'); x.on('data', (c) => { d += c; }); x.on('end', () => ok({ status: x.statusCode, headers: x.headers, text: d, ms: ms(), get json() { try { return JSON.parse(d); } catch { return undefined; } } }));
      x.on('error', () => ok({ status: 0, error: 'aborted', text: d, headers: {}, ms: ms() }));
    });
    r.on('timeout', () => r.destroy(new Error('timeout')));
    r.on('error', (e) => ok({ status: 0, error: e.code || e.message, text: '', headers: {}, ms: ms() }));
    r.end(data);
  });
}

/** SQL that asks the database for the time gets the real time, not the simulated one. Tell the user. */
function nativeClocks(dir) {
  const hits = [], re = /CURRENT_TIMESTAMP|\b(?:datetime|DATETIME)\(\s*['"]now|(?<![.\w])NOW\(\)|(?<![.\w])unixepoch\(\s*\)|@default\(now\(\)\)|\bfunc\.(?:now|current_timestamp)\(/;
  const skip = /^(node_modules|venv|env|site-packages|__pycache__|dist|build|public|test|tests|docs|\..*)$/;
  const walk = (d, depth) => {
    if (depth > 6 || hits.length >= 5) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (skip.test(e.name)) continue;
      const p = path.join(d, e.name);
      try { if (e.isDirectory()) walk(p, depth + 1); else if (/\.(m?[jt]s|cjs|py|sql|prisma)$/.test(e.name) && fs.statSync(p).size < 5e5 && re.test(fs.readFileSync(p, 'utf8')) && hits.length < 5) hits.push(path.relative(dir, p)); } catch {}
    }
  };
  walk(dir, 0); return hits;
}

function dirSizes(dir) {
  const out = {};
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { if (e.name === 'node_modules' || e.name === '.git') continue; const p = path.join(d, e.name); try { if (e.isDirectory()) walk(p); else if (e.isFile()) out[path.relative(dir, p)] = fs.statSync(p).size; } catch {} } };
  walk(dir); return out;
}

/** Does the project use a database whose clock Day365 cannot move? */
function otherDatabase(dir) {
  return ['package.json', 'requirements.txt', 'pyproject.toml', 'Pipfile'].some((f) => { try { return /\b(pg|postgres|postgresql|mysql2?|mariadb|psycopg\w*|asyncpg|pymysql|mysqlclient|tedious|oracledb|(?<!better-)sqlite3)\b/i.test(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { return false; } });
}

// Apps that are running now. Whatever ends this process also ends them, with everything they started.
const running = new Set();
const kill = (child, signal) => {
  if (process.platform === 'win32') spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore' });
  else try { process.kill(-child.pid, signal); } catch {}
};
process.on('exit', () => { for (const a of running) a.abandon(); });

/** Start the app on simulated time. The caller moves the clock with `advance`. */
export async function launch(opt, moveTime = true) {
  // Windows cannot give Python a time zone by name, so there it keeps the zone of the computer.
  const winPython = process.platform === 'win32' && /(^|[\\/])(py|python[\d.]*|uv|uvx|flask|uvicorn|fastapi|hypercorn|waitress-serve|django-admin|celery)(\.exe)?$/i.test(opt.command[0]);
  const { command, days = 365, log = () => {} } = opt;
  const tz = winPython ? Intl.DateTimeFormat().resolvedOptions().timeZone : opt.tz;
  const start = opt.start ?? Date.now(), token = randomUUID();
  const work = opt.inPlace ? opt.cwd : sandbox(opt.cwd);
  const port = opt.port || await freePort();
  const sock = process.platform === 'win32' ? `\\\\.\\pipe\\day365-${process.pid}-${port}` : path.join(os.tmpdir(), `day365-${process.pid}-${port}.sock`);
  const procs = new Map(), waiters = new Map();
  let nextId = 0, moved = 0, movedAt;
  const rec = { start, days, tz, moveTime, events: [], logs: [], probes: [], stats: [], files: [], promises: [], requests: 0, work };
  const app = { rec, port, work, day: 0, exited: null };
  const server = net.createServer((c) => serve(c, false));
  const serve = (c, guarded) => {
    let buf = ''; c.setEncoding('utf8'); c.on('error', () => {});
    c.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { let m; try { m = JSON.parse(buf.slice(0, i)); } catch { return c.destroy(); } buf = buf.slice(i + 1); if (m.type === 'hello') { if (guarded && m.token !== token) return c.destroy(); procs.set(c, m); } else if (guarded && !procs.has(c)) return c.destroy(); else if (m.type === 'done') { const w = waiters.get(m.re); waiters.delete(m.re); if (typeof w === 'function') w(m); } else { rec.events.push({ ...m, day: app.day }); if (opt.verbose) log(`[day ${app.day}] day365 event ${JSON.stringify(m).slice(0, 300)}`); } } });
    c.on('close', () => { procs.delete(c); for (const [k, w] of waiters) if (w.c === c) { w(null); waiters.delete(k); } });
  };
  await new Promise((ok, no) => { server.on('error', no); server.listen(sock, ok); });
  // Python cannot read and write a Windows pipe at the same time, so there it gets a local port and a token.
  const tcp = process.platform === 'win32' ? net.createServer((c) => serve(c, true)) : null;
  if (tcp) await new Promise((ok, no) => { tcp.on('error', no); tcp.listen(0, '127.0.0.1', ok); });

  const databases = app.databases = [];
  const forget = () => { server.close(); tcp?.close(); try { fs.unlinkSync(sock); } catch {} if (!opt.inPlace && !opt.keep) fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 }); };
  try { for (const k of ['mysql', 'postgres']) if (opt[k]) databases.push(await startDatabase(k, opt[k], start - Date.now(), opt.note)); } catch (e) { await Promise.all(databases.map((d) => d.stop())); forget(); throw e; }
  // {postgres} and {mysql} in --env stand for user:password@host:port/name
  const env = { ...Object.assign({}, ...databases.map((d) => d.env)), ...Object.fromEntries(Object.entries(opt.env || {}).map(([k, v]) => [k, databases.reduce((t, d) => t.replaceAll(`{${d.which}}`, d.address), String(v))])) };
  const began = movedAt = Date.now(); // the app and its databases start at the same simulated moment
  await Promise.all(databases.map((d) => d.set(start - began)));

  const child = spawn(command[0], command.slice(1), {
    cwd: work, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32', // a group of its own, to stop it with all it started
    env: { ...process.env, PORT: String(port), ...env, ...(tz ? { TZ: tz } : {}), NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --require ${JSON.stringify(PRELOAD)}`.trim(), DAY365_SOCKET: sock,
      PYTHONPATH: [PYTHON, process.env.PYTHONPATH, env.PYTHONPATH].filter(Boolean).join(path.delimiter), PYTHONUNBUFFERED: '1', DAY365_PYTHON: tcp ? `tcp:${tcp.address().port}` : sock, DAY365_TOKEN: token,
      GUNICORN_CMD_ARGS: `--timeout 0 ${env.GUNICORN_CMD_ARGS ?? process.env.GUNICORN_CMD_ARGS ?? ''}`, // its watchdog would kill a worker whose clock runs ahead
      DAY365_START: String(start), DAY365_REAL_START: String(began), DAY365_DATABASES: databases.map((d) => d.clockPort).join(','), DAY365_POSTGRES: String(databases.find((d) => d.which === 'postgres')?.port ?? ''), DAY365_MYSQL: String(databases.find((d) => d.which === 'mysql')?.port ?? ''), DAY365_ALLOW_NET: (opt.allowNet || []).join(',') },
  });
  app.abandon = () => { kill(child, 'SIGKILL'); try { forget(); } catch {} };
  running.add(app);
  child.on('exit', (code, signal) => { app.exited = { code, signal, day: app.day }; });
  child.on('error', (e) => { app.exited = { code: -1, error: e.message, day: app.day }; });
  for (const s of ['stdout', 'stderr']) { let b = ''; child[s].setEncoding('utf8'); child[s].on('data', (d) => { b += d; const l = b.split('\n'); b = l.pop(); for (const line of l) if (line.trim()) { if (rec.logs.length < 200000) rec.logs.push({ day: app.day, s, line: line.slice(0, 500) }); if (opt.verbose) log(`[day ${app.day}] ${line}`); } }); }
  const call = (msg) => Promise.all([...procs.keys()].map((c) => new Promise((ok) => { const id = ++nextId; ok.c = c; waiters.set(id, ok); c.write(JSON.stringify({ ...msg, id }) + '\n'); })));

  const raw = requester(port);
  app.request = async (...a) => { rec.requests++; return raw(...a); };
  app.processes = () => procs.size;
  app.stop = async () => {
    if (!app.exited) { kill(child, 'SIGTERM'); await Promise.race([new Promise((r) => child.on('exit', r)), new Promise((r) => setTimeout(r, 3000))]); }
    kill(child, 'SIGKILL'); running.delete(app); // also what the app left running
    for (const c of procs.keys()) c.destroy(); await Promise.all(databases.map((d) => d.stop())); forget();
  };
  /** Simulated time now. Between jumps it runs at normal speed. */
  app.now = () => start + moved + (moveTime ? Date.now() - movedAt : 0);
  /** Move the clock to `to` milliseconds after the start. Several processes go together, an hour at a time. */
  app.advance = async (to) => {
    while (moved < to && !app.exited) {
      const next = procs.size > 1 ? Math.min(to, (Math.floor(moved / 36e5) + 1) * 36e5) : to;
      if (moveTime) await call({ cmd: 'advance', to: start + next });
      moved = next; movedAt = Date.now();
    }
    app.check();
  };
  app.stats = async () => { const st = (await call({ cmd: 'stats', gc: true })).filter(Boolean); return { day: app.day, heap: st.reduce((a, s) => a + s.heap, 0), timers: st.reduce((a, s) => a + s.timers, 0) }; };
  app.check = () => { // never call an app healthy when the clock itself failed
    const broken = rec.events.find((e) => e.type === 'internal'), lost = databases.find((d) => d.lost);
    if (broken) throw new Error(`Day365 has a bug and stopped. Please report it: https://github.com/laaielichter/day365/issues/new\n${broken.message}`);
    if (lost) throw new Error(`The ${lost.name} container stopped on day ${app.day}. Give Docker more memory, or try fewer --days.`);
  };

  try {
    rec.nativeClocks = nativeClocks(work);
    const t0 = Date.now(); let up = false;
    while (Date.now() - t0 < (opt.bootTimeout || 60000) && !app.exited) { const r = await raw('GET', opt.ready || '/', { timeout: 3000 }); if (r.status) { up = true; break; } await new Promise((r) => setTimeout(r, 200)); }
    if (!up) throw new Error(`The app did not answer on port ${port}. ${app.exited ? app.exited.error ?? `It exited with code ${app.exited.code}.` : 'It must listen on $PORT, or pass --port.'}\n${rec.logs.slice(-15).map((l) => l.line).join('\n')}`);
    for (let i = 0; i < 100 && !procs.size && !app.exited; i++) await new Promise((r) => setTimeout(r, 20));
    if (!procs.size) throw new Error('The app runs, but Day365 could not give it a clock. It works for Node and for Python 3.9 or newer (not with python -I, -E or -S).');
    return app;
  } catch (e) { await app.stop(); throw e; }
}

/** One pass. `moveTime:false` is the control run: same load, clock stays on day 0. */
export async function simulate(opt, moveTime = true) {
  const { days = 365, probes = [], log = () => {} } = opt;
  const app = await launch(opt, moveTime), { rec, work } = app;
  const routes = createHash('sha256');
  const request = (method, url, ...args) => {
    routes.update(JSON.stringify([app.day, method, url]));
    return app.request(method, url, ...args);
  };
  try {
    const scenario = opt.scenario ? await import(`${pathToFileURL(path.resolve(opt.scenario))}?${moveTime}${fs.statSync(opt.scenario).mtimeMs}`) : {};
    const ctx = { request, state: {}, control: !moveTime, get day() { return app.day; }, get now() { return new Date(rec.start + (moveTime ? app.day : 0) * DAY); }, work, port: app.port };
    if (scenario.setup) await scenario.setup(ctx);
    const sampleEvery = Math.max(1, Math.floor(days / 24));
    const real0 = Date.now();
    for (; app.day <= days && !app.exited; app.day++) {
      const { day } = app;
      if (scenario.day) try { await scenario.day(ctx); } catch (e) { rec.promises.push({ day, name: 'scenario', message: e.message }); }
      for (const p of probes) { const r = await request('GET', p); rec.probes.push({ day, path: p, status: r.status, ms: r.ms, error: r.error }); }
      for (const [name, fn] of Object.entries(scenario.promises || {})) try { const v = await fn(ctx); if (v !== true && v !== undefined) rec.promises.push({ day, name, message: String(v) }); } catch (e) { rec.promises.push({ day, name, message: e.message }); }
      if (app.exited) break;
      if (day % sampleEvery === 0 || day === days) { rec.stats.push(await app.stats()); rec.files.push({ day, sizes: dirSizes(work) }); }
      app.check();
      if (day === days) break;
      const tA = Date.now(); await app.advance((day + 1) * DAY);
      if (opt.verbose && moveTime) log(`[day ${day}] day365 advance took ${Date.now() - tA} ms, ${app.processes()} process(es)`);
      if (opt.progress && day % 5 === 0) opt.progress(day, days, new Date(rec.start + day * DAY));
    }
    rec.realMs = Date.now() - real0; rec.processes = app.processes();
    if (app.databases.length || (rec.events.some((e) => e.type === 'sqlite') && !otherDatabase(work))) rec.nativeClocks = [];
    if (app.exited) rec.exited = app.exited;
    if (scenario.finish) await scenario.finish(ctx);
    rec.routeDigest = routes.digest('hex');
    return rec;
  } finally { await app.stop(); }
}

export async function run(opt) {
  const { analyse } = await import('./detect.mjs');
  const year = await simulate(opt, true);
  // Nothing found? Then there is nothing to double-check.
  const control = opt.control === false || !analyse(year, null).length ? null : await simulate(opt, false);
  return { year, control, findings: analyse(year, control) };
}
