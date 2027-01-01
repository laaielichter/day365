'use strict';
// Loaded into the app with --require. Replaces every JavaScript clock and timer
// with a virtual one that the runner can move forward. The OS clock is untouched.
const addr = process.env.DAY365_SOCKET;
if (addr) {
  const net = require('node:net');
  const fs = require('node:fs');
  const timers = require('node:timers');
  const timersP = require('node:timers/promises');
  const util = require('node:util');
  const Module = require('node:module');
  const { performance, PerformanceObserver } = require('node:perf_hooks');
  const { AsyncResource, createHook } = require('node:async_hooks');
  const { isMainThread } = require('node:worker_threads');

  const R = {
    Date, now: Date.now.bind(Date),
    setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout,
    setInterval: globalThis.setInterval, clearInterval: globalThis.clearInterval,
    setImmediate: globalThis.setImmediate,
    perf: performance.now.bind(performance), hr: process.hrtime.bind(process),
    hrb: process.hrtime.bigint.bind(process.hrtime), uptime: process.uptime.bind(process),
    write: net.Socket.prototype.write, connect: net.Socket.prototype.connect,
  };
  const TICK = Number(process.env.DAY365_TICK || 60000);
  const allowNet = new Set((process.env.DAY365_ALLOW_NET || '').split(',').filter(Boolean));

  // ---- clock ----
  let skew = Number(process.env.DAY365_START || R.now()) - Number(process.env.DAY365_REAL_START || R.now());
  const skew0 = skew;
  let frozen = null; // virtual ms while advancing
  const vnow = () => (frozen !== null ? frozen : R.now() + skew);
  // Anchor all duration clocks to the same nanosecond counter. Subtracting
  // Date.now() during a freeze made them run backwards on each ms boundary.
  let extra = 0n, anchor, wall;
  const monotonic = () => frozen === null ? R.hrb() + extra
    : anchor + BigInt(Math.round((frozen - wall) * 1e6));
  const origin = R.hrb(), perf = R.perf(), uptime = R.uptime();
  const elapsed = () => Number(monotonic() - origin) / 1e6;
  // Ring buffer of [real ms, skew from then on], to map file times to virtual time. Lives outside the JS
  // heap so the simulator does not show up in the app's own memory numbers.
  const SEG = 1 << 18, segT = new Float64Array(SEG), segS = new Float64Array(SEG); let segN = 0;
  const seg = (t, k) => { segT[segN % SEG] = t; segS[segN % SEG] = k; segN++; };

  class VDate extends R.Date {
    constructor(...a) { if (a.length) super(...a); else super(vnow()); }
    static now() { return vnow(); }
  }
  // Date() without new must still return a string
  const DateProxy = new Proxy(VDate, { apply: () => new VDate().toString() });
  Object.defineProperty(VDate, 'name', { value: 'Date' });
  VDate.prototype.constructor = DateProxy;
  Object.defineProperty(VDate, Symbol.hasInstance, { value: (x) => x instanceof R.Date });
  globalThis.Date = DateProxy;

  performance.now = () => perf + elapsed();
  process.uptime = () => uptime + elapsed() / 1000;
  const hrtime = (prev) => {
    const t = monotonic();
    const s = Number(t / 1000000000n), n = Number(t % 1000000000n);
    if (!prev) return [s, n];
    let ds = s - prev[0], dn = n - prev[1];
    if (dn < 0) { ds--; dn += 1e9; }
    return [ds, dn];
  };
  hrtime.bigint = monotonic;
  process.hrtime = hrtime;

  // ---- control channel ----
  let ctl; let ctlReady = false; const backlog = [];
  const send = (m) => {
    const s = JSON.stringify(m) + '\n';
    if (ctlReady) R.write.call(ctl, s); else backlog.push(s);
  };
  const event = (type, data) => send({ type, pid: process.pid, at: vnow(), ...data });

  // ---- databases: a jump of this clock is a jump for them too, before the app does anything with it ----
  const databases = (process.env.DAY365_DATABASES || '').split(',').filter(Boolean).map((port) => {
    const s = new net.Socket(), asked = []; let gone = false;
    R.connect.call(s, { port: Number(port), host: '127.0.0.1' }); s.setNoDelay(true); s.unref();
    s.on('data', (d) => { for (const b of d) if (b === 10) asked.shift()?.(); });
    s.on('error', () => {}); s.on('close', () => { gone = true; for (const f of asked.splice(0)) f(); });
    return (ms) => new Promise((ok) => { if (gone) return ok(); asked.push(ok); R.write.call(s, `${Math.round(ms)}\n`); });
  });
  const tellDatabases = () => Promise.all(databases.map((tell) => tell(frozen - R.now())));

  // ---- timers ----
  const heap = [];
  let seq = 0, refs = 0, keepAlive = null, wake = null, wakeAt = Infinity, live = 0;
  const less = (a, b) => a.at < b.at || (a.at === b.at && a.order < b.order);
  const push = (h) => {
    let i = heap.push(h) - 1;
    while (i > 0) { const p = (i - 1) >> 1; if (!less(heap[i], heap[p])) break; [heap[i], heap[p]] = [heap[p], heap[i]]; i = p; }
  };
  const pop = () => {
    const top = heap[0], last = heap.pop();
    if (heap.length) {
      heap[0] = last; let i = 0;
      for (;;) { let c = 2 * i + 1; if (c >= heap.length) break; if (c + 1 < heap.length && less(heap[c + 1], heap[c])) c++; if (!less(heap[c], heap[i])) break; [heap[i], heap[c]] = [heap[c], heap[i]]; i = c; }
    }
    return top;
  };
  const peek = () => { while (heap.length && heap[0].stamp !== heap[0].t._stamp) pop(); return heap[0]; };
  const setRefs = (d) => {
    refs += d;
    if (refs > 0 && !keepAlive) keepAlive = R.setInterval(() => {}, 1 << 30);
    if (refs === 0 && keepAlive) { R.clearInterval(keepAlive); keepAlive = null; }
  };
  const byId = new Map();
  const overflowSeen = new Set();
  class Timeout {
    constructor(fn, ms, args, repeat) {
      ms = +ms;
      if (ms > 2147483647) { // Node really does this: a delay above ~24.8 days fires after 1 ms
        const where = caller();
        if (!overflowSeen.has(where)) { overflowSeen.add(where); event('overflow', { ms, where, repeat }); }
        ms = 1;
      }
      if (!(ms >= 1)) ms = 1;
      this._idleTimeout = ms; this._onTimeout = fn; this._args = args; this._repeat = repeat ? ms : null;
      this._ref = true; this._live = false; this._id = ++seq; this._stamp = 0;
      this._res = new AsyncResource('Timeout');
      arm(this);
    }
    ref() { if (!this._ref) { this._ref = true; if (this._live) setRefs(1); } return this; }
    unref() { if (this._ref) { this._ref = false; if (this._live) setRefs(-1); } return this; }
    hasRef() { return this._ref; }
    refresh() { if (this._onTimeout) arm(this); return this; }
    close() { disarm(this); return this; }
    [Symbol.toPrimitive]() { byId.set(this._id, this); return this._id; }
  }
  if (Symbol.dispose) Timeout.prototype[Symbol.dispose] = function () { disarm(this); };
  function arm(t) {
    const base = vnow(); let at = base + t._idleTimeout;
    // While fast-forwarding, sub-minute timers fire once per virtual minute, exactly on the minute.
    if (frozen !== null && t._idleTimeout < TICK) at = Math.ceil((at) / TICK) * TICK;
    if (!t._live) { t._live = true; live++; if (t._ref) setRefs(1); }
    t._stamp = ++seq;
    push({ at, order: seq, stamp: seq, t });
    if (frozen === null) schedule();
  }
  function disarm(t) {
    if (!t._live) return;
    t._live = false; live--; t._stamp = -1; byId.delete(t._id); if (t._ref) setRefs(-1);
  }
  function schedule() { // between jumps, virtual time flows at normal speed
    const h = peek();
    if (!h) return;
    if (wake && wakeAt <= h.at) return;
    if (wake) R.clearTimeout(wake);
    wakeAt = h.at;
    wake = R.setTimeout(() => { wake = null; wakeAt = Infinity; if (frozen === null) { fireDue(vnow()); schedule(); } }, Math.max(0, Math.min(h.at - vnow(), 1 << 30)));
    wake.unref();
  }
  function fire(h) {
    const t = h.t;
    if (t._repeat !== null) arm(t); else { disarm(t); }
    if (typeof t._onTimeout === 'function') t._res.runInAsyncScope(t._onTimeout, t, ...t._args);
  }
  function fireDue(limit) {
    let h;
    while ((h = peek()) && h.at <= limit) {
      pop();
      try { fire(h); } catch (e) { R.setImmediate(() => { throw e; }); }
    }
  }
  const check = (fn) => { if (typeof fn !== 'function') { const e = new TypeError('The "callback" argument must be of type function. Received ' + util.inspect(fn)); e.code = 'ERR_INVALID_ARG_TYPE'; throw e; } };
  const setTimeoutV = function setTimeout(fn, ms, ...a) { check(fn); return new Timeout(fn, ms, a, false); };
  const setIntervalV = function setInterval(fn, ms, ...a) { check(fn); return new Timeout(fn, ms, a, true); };
  const clearV = function clearTimeout(t) {
    if (t instanceof Timeout) return disarm(t);
    if (typeof t === 'number' || typeof t === 'string') { const x = byId.get(+t); if (x) disarm(x); return; }
    if (t) R.clearTimeout(t);
  };
  const abortErr = (s) => { const e = new Error('The operation was aborted', { cause: s.reason }); e.name = 'AbortError'; e.code = 'ABORT_ERR'; return e; };
  const sleep = (ms, value, o = {}) => new Promise((res, rej) => {
    const s = o && o.signal; if (s && s.aborted) return rej(abortErr(s));
    const onAbort = () => { disarm(t); rej(abortErr(s)); };
    const t = setTimeoutV(() => { if (s) s.removeEventListener('abort', onAbort); res(value); }, ms);
    if (o && o.ref === false) t.unref();
    if (s) s.addEventListener('abort', onAbort, { once: true });
  });
  async function* every(ms, value, o) { for (;;) { await sleep(ms, undefined, o); yield value; } }
  Object.defineProperty(setTimeoutV, util.promisify.custom, { enumerable: true, get: () => sleep });
  globalThis.setTimeout = timers.setTimeout = setTimeoutV;
  globalThis.setInterval = timers.setInterval = setIntervalV;
  globalThis.clearTimeout = timers.clearTimeout = clearV;
  globalThis.clearInterval = timers.clearInterval = clearV;
  timersP.setTimeout = sleep; timersP.setInterval = every;
  if (timersP.scheduler) try { timersP.scheduler.wait = (ms, o) => sleep(ms, undefined, o); } catch {}

  function caller() {
    const lines = (new Error().stack || '').split('\n').slice(1).filter((l) => !l.includes(__filename) && !l.includes('node:'));
    return (lines[0] || 'unknown').trim().replace(/^at /, '').replace(process.cwd() + '/', '');
  }

  // ---- file times: files written during the run belong to the virtual moment they were written ----
  // Kernels stamp files up to 4 ms late, so the clock pauses 5 ms after a write. That is capped, because an
  // app that writes every minute would take an hour. After the cap, file ages are right to within hours.
  let wrote = false, pauses = 4000;
  const born = R.now() - R.uptime() * 1000; seg(born, skew0);
  const toVirtual = (ms) => {
    if (!(ms > born) || ms > R.now() + 1000) return ms;
    let lo = Math.max(0, segN - SEG), hi = segN - 1;
    while (lo < hi) { const m = Math.floor((lo + hi + 1) / 2); if (segT[m % SEG] <= ms + 4) lo = m; else hi = m - 1; }
    return ms + segS[lo % SEG];
  };
  // A kernel timestamp can fall on either side of a fast jump. Remember
  // completed synchronous writes while the virtual clock is paused.
  const writtenAt = new Map(), stat = fs.statSync, fstat = fs.fstatSync;
  const identity = s => [s.dev, s.ino, s.mtimeMs, s.birthtimeMs, s.size].join(':');
  function remember(file) {
    try {
      const s = typeof file === 'number' ? fstat(file) : stat(file);
      if (!s.ino || !s.isFile()) return;
      const key = identity(s);
      writtenAt.delete(key);
      if (writtenAt.size >= 4096) writtenAt.delete(writtenAt.keys().next().value);
      writtenAt.set(key, frozen);
    } catch { /* A successful write can outlive its path. Keep the segment fallback. */ }
  }
  const fixStats = (s) => {
    const pinned = writtenAt.size && s && typeof s.mtimeMs === 'number' ? writtenAt.get(identity(s)) : undefined;
    if (s && typeof s.mtimeMs === 'number') for (const k of ['atime', 'mtime', 'ctime', 'birthtime']) { const v = k === 'mtime' && pinned !== undefined ? pinned : toVirtual(s[k + 'Ms']); s[k + 'Ms'] = v; s[k] = new R.Date(v); }
    return s;
  };
  const noteWrite = (o, keys) => { for (const k of keys) { const f = o[k]; if (typeof f === 'function') o[k] = function (...a) { wrote = true; return f.apply(this, a); }; } };
  for (const k of ['writeFileSync', 'appendFileSync', 'copyFileSync', 'writeSync']) {
    const original = fs[k];
    fs[k] = function (...args) {
      wrote = true;
      const result = original.apply(this,args);
      if (frozen !== null && result !== 0) remember(args[k === 'copyFileSync' ? 1 : 0]);
      return result;
    };
  }
  noteWrite(fs, ['writeFile', 'appendFile', 'copyFile', 'createWriteStream']);
  noteWrite(fs.promises, ['writeFile', 'appendFile', 'copyFile', 'open']);
  for (const k of ['statSync', 'lstatSync', 'fstatSync']) { const o = fs[k]; fs[k] = function (...a) { return fixStats(o.apply(this, a)); }; }
  for (const k of ['stat', 'lstat', 'fstat']) {
    const o = fs[k];
    fs[k] = function (...a) { const cb = a.pop(); return o.call(this, ...a, typeof cb === 'function' ? (e, s) => cb(e, fixStats(s)) : cb); };
  }
  for (const k of ['stat', 'lstat']) { const o = fs.promises[k]; fs.promises[k] = async function (...a) { return fixStats(await o.apply(this, a)); }; }

  // ---- network: nothing leaves this machine, and waiting for a reply holds the clock ----
  const waiting = new Set(), speaksFirst = new Set(['3306', process.env.DAY365_MYSQL]), saysReady = new Set(['5432', process.env.DAY365_POSTGRES]);
  const isLocal = (h) => !h || h === 'localhost' || h === '::1' || h === '::' || h === '0.0.0.0' || /^127\./.test(h) || /^::ffff:127\./.test(h);
  const blocked = new Set();
  net.Socket.prototype.connect = function (...a) {
    const o = Array.isArray(a[0]) ? a[0][0] : typeof a[0] === 'object' ? a[0] : typeof a[0] === 'string' && isNaN(a[0]) ? { path: a[0] } : { port: a[0], host: a[1] };
    const host = o && !o.path ? o.host : null;
    if (host && !isLocal(host) && !allowNet.has(host) && !allowNet.has('*')) {
      if (!blocked.has(host)) { blocked.add(host); event('blocked', { host }); }
      const e = new Error(`connect ECONNREFUSED ${host}:${o.port} (blocked by day365)`); e.code = 'ECONNREFUSED'; e.errno = -111; e.syscall = 'connect'; e.address = host; e.port = o.port;
      process.nextTick(() => this.destroy(e));
      return this;
    }
    if (!this.__d365) {
      this.__d365 = true;
      let tail = '';
      this.on('data', (d) => {
        if (!saysReady.has(String(o && o.port)) || typeof d === 'string') return waiting.delete(this);
        // PostgreSQL answers in parts. It is done when it says that it is ready, or that it wants the data of a COPY.
        tail = (tail + d.toString('latin1', Math.max(0, d.length - 6))).slice(-6);
        if (/^Z\0\0\0\x05[ITE]$/.test(tail) || d[0] === 71 || d[0] === 87) waiting.delete(this);
      });
      this.on('close', () => waiting.delete(this));
      // A connection that is still opening holds the clock too. MySQL speaks first, so there it is open after the greeting.
      this.on('connect', () => { if (!speaksFirst.has(String(o && o.port))) waiting.delete(this); });
    }
    waiting.add(this);
    return R.connect.apply(this, a);
  };
  net.Socket.prototype.write = function (...a) { if (this.__d365) waiting.add(this); return R.write.apply(this, a); };

  // ---- known schedulers: record every run so missed and double runs can be proven ----
  let jobs = 0;
  const watch = (lib, expr, fn, tz) => {
    if (typeof fn !== 'function') return fn;
    const id = ++jobs, where = caller();
    event('job', { id, lib, expr: String(expr), tz, where });
    return function (...a) { event('run', { id }); return fn.apply(this, a); };
  };
  const patched = new WeakSet(), swapped = new WeakMap();
  const wrapLast = (lib, a) => { const i = a.findIndex((x) => typeof x === 'function'), op = a.find((x) => x && typeof x === 'object' && !(x instanceof R.Date)); if (i > 0 && typeof a[0] === 'string') a[i] = watch(lib, a[0], a[i], op && op.timezone); return a; };
  const patchers = {
    'node-cron': (m) => { for (const t of [m, m.default]) if (t && typeof t.schedule === 'function' && !patched.has(t)) { const o = t.schedule; patched.add(t); try { t.schedule = function (e, f, op) { return o.call(this, e, watch('node-cron', e, f, op && op.timezone), op); }; } catch {} } },
    croner: (m) => { const C = m.Cron || m.default || m; if (typeof C !== 'function') return; const W = new Proxy(C, { construct: (T, a) => new T(...wrapLast('croner', a)), apply: (T, t, a) => new C(...wrapLast('croner', a)) }); return typeof m === 'function' ? W : new Proxy(m, { get: (o, k) => (o[k] === C ? W : o[k]) }); },
    'node-schedule': (m) => { if (patched.has(m)) return; patched.add(m); const o = m.scheduleJob; m.scheduleJob = function (...a) { const i = a.findIndex((x) => typeof x === 'function'); if (i > 0) a[i] = watch('node-schedule', typeof a[i - 1] === 'object' ? JSON.stringify(a[i - 1]) : a[i - 1], a[i]); return o.apply(this, a); }; },
  };

  // ---- SQLite asks the computer for the time. Let it ask this clock instead. ----
  const sqlNow = () => new R.Date(vnow()).toISOString().replace('T', ' ').slice(0, 23);
  const sqlite = (Db) => {
    const proto = Db && Db.prototype;
    if (!proto || typeof proto.function !== 'function' || patched.has(proto)) return;
    patched.add(proto);
    const prepare = proto.prepare, done = new WeakSet(); let plain;
    const ask = (name, a) => {
      if (!plain) { plain = new Db(':memory:'); done.add(plain); }
      const v = prepare.call(plain, `SELECT ${name}(${a.map(() => '?').join()}) AS v`).get(...a).v;
      return name === 'unixepoch' && Number.isInteger(v) ? BigInt(v) : v; // a number would become a REAL
    };
    const follow = (name) => {
      const i = name === 'strftime' ? 1 : 0;
      return (...a) => {
        const word = typeof a[i] === 'string' ? a[i].toLowerCase() : '';
        if (a.length === i || word === 'subsec' || word === 'subsecond') a.splice(i, 0, sqlNow());
        else if (word === 'now') a[i] = sqlNow();
        return ask(name, a);
      };
    };
    const give = (db) => {
      if (done.has(db) || db.open === false || db.isOpen === false) return;
      done.add(db);
      for (const n of ['date', 'time', 'datetime', 'julianday', 'unixepoch', 'strftime']) db.function(n, { varargs: true, deterministic: true }, follow(n));
      db.function('current_timestamp', { deterministic: true }, () => sqlNow().slice(0, 19));
      db.function('current_date', { deterministic: true }, () => sqlNow().slice(0, 10));
      db.function('current_time', { deterministic: true }, () => sqlNow().slice(11, 19));
      if (!give.told) { give.told = true; event('sqlite'); }
    };
    for (const k of ['prepare', 'exec']) { const o = proto[k]; proto[k] = function (...a) { try { give(this); } catch {} return o.apply(this, a); }; }
  };
  { // part of Node since 22.5. Loading it prints a warning that the app did not ask for.
    const warn = process.emitWarning; process.emitWarning = () => {};
    try { sqlite(require('node:sqlite').DatabaseSync); } catch {}
    process.emitWarning = warn;
  }
  const isBetterSqlite = (req) => req === 'better-sqlite3' || (typeof req === 'string' && /[\\/]better-sqlite3[\\/]lib[\\/]index\.js$/.test(req));

  // ---- programs that the app starts begin at the simulated moment ----
  const cp = require('node:child_process');
  const clockEnv = () => ({ DAY365_START: String(vnow()), DAY365_REAL_START: String(R.now()) });
  const spawn = cp.ChildProcess.prototype.spawn;
  cp.ChildProcess.prototype.spawn = function (o, ...a) {
    if (o && Array.isArray(o.envPairs)) { const c = clockEnv(); o.envPairs = o.envPairs.map((p) => { const k = p.slice(0, p.indexOf('=')); return Object.hasOwn(c, k) ? `${k}=${c[k]}` : p; }); }
    return spawn.call(this, o, ...a);
  };
  for (const k of ['spawnSync', 'execSync', 'execFileSync']) { const o = cp[k]; cp[k] = function (...a) { Object.assign(process.env, clockEnv()); return o.apply(this, a); }; }

  const load = Module._load;
  Module._load = function (req, ...rest) { const m = load.call(this, req, ...rest); if (m && isBetterSqlite(req)) { try { sqlite(m); } catch {} return m; } if (!m || !Object.hasOwn(patchers, req)) return m; if (swapped.has(m)) return swapped.get(m); try { const w = patchers[req](m) || m; swapped.set(m, w); return w; } catch { return m; } };

  // ---- fast-forward ----
  // The clock may only jump when the app is truly idle. JavaScript cannot see native work (SQLite, DNS,
  // files, bcrypt, child processes) directly, so follow it through async_hooks.
  const persistent = /^(PROMISE|TickObject|Immediate|Timeout|Timers|Microtask|TCP|PIPE|TTY|UDPWRAP|SIGNALWRAP|MESSAGEPORT|WORKER|FSEVENT|STATWATCHER|DNSCHANNEL|TLSWRAP|HTTP|FILEHANDLE$|DIRHANDLE$|ELDHISTOGRAM|INSPECTOR|QUIC|bound-|Object$|AsyncResource)/;
  const work = new Map(), random = new Map(), ignored = new Map(), zlibId = new WeakMap(), zlibProto = new WeakSet();
  // A zlib stream lives long and does many small jobs, so count its jobs, not the stream.
  const followZlib = (id, handle) => {
    zlibId.set(handle, id);
    const proto = Object.getPrototypeOf(handle);
    if (!proto || zlibProto.has(proto) || typeof proto.write !== 'function') return;
    zlibProto.add(proto); const write = proto.write;
    proto.write = function (...a) { const z = zlibId.get(this); if (z) work.set(z, 'ZLIB'); return write.apply(this, a); };
  };
  let atOnce = false; // the same for pbkdf2Sync and its family
  const cryptoLib = require('node:crypto');
  for (const k of Object.keys(cryptoLib)) if (/Sync$/.test(k) && typeof cryptoLib[k] === 'function') {
    const o = cryptoLib[k]; cryptoLib[k] = function (...a) { atOnce = true; try { return o.apply(this, a); } finally { atOnce = false; } };
  }
  createHook({
    init(id, type, _, resource) {
      if (type === 'ZLIB') return followZlib(id, resource);
      if (atOnce || persistent.test(type) || (ignored.get(type) || 0) > 4) return;
      work.set(id, type); if (type === 'RANDOMBYTESREQUEST') random.set(id, resource);
    },
    before(id) { work.delete(id); random.delete(id); }, // the result is in; anything started next counts as new work
    destroy(id) { work.delete(id); random.delete(id); },
  }).enable();
  const busy = () => {
    // randomBytes(8) without a callback is done at once, but looks like work until it is garbage collected.
    for (const [id, job] of random) if (!job.ondone) work.delete(id);
    random.clear();
    return work.size + waiting.size;
  };
  const tickImm = () => new Promise((r) => R.setImmediate(r));
  const PATIENCE = 3000;
  async function settle() {
    await tickImm();
    if (!busy()) return;
    const t0 = R.now(); let calm = 0;
    while (calm < 3) {
      if (R.now() - t0 > 3) await new Promise((r) => R.setTimeout(r, 1)); else await tickImm();
      if (busy()) calm = 0; else calm++;
      if (R.now() - t0 > PATIENCE) { // something never ends (a long poll, a daemon): stop waiting for it
        for (const type of new Set(work.values())) ignored.set(type, (ignored.get(type) || 0) + 1);
        event('impatient', { types: [...new Set(work.values())], sockets: waiting.size });
        work.clear(); waiting.clear(); return;
      }
    }
  }
  async function advance(to) {
    anchor = monotonic();
    wall = frozen = vnow(); if (wake) { R.clearTimeout(wake); wake = null; wakeAt = Infinity; }
    let fired = 0;
    await settle();
    for (;;) {
      const h = peek();
      if (!h || h.at > to) break;
      if (h.at - frozen > 72e5 || (wrote && pauses-- > 0)) await new Promise((r) => R.setTimeout(r, 5)); // keep file times on both sides of the jump apart
      wrote = false;
      if (h.at > frozen) frozen = h.at;
      { const t = R.now(); seg(t, frozen - t); }
      if (databases.length) await tellDatabases();
      const now = frozen; let x;
      while ((x = peek()) && x.at <= now) {
        pop(); fired++;
        // Run tied callbacks outside this async continuation. Node drains
        // nextTicks and nested promise jobs before the next timer is chosen.
        const invoke = () => {
          if (x.stamp !== x.t._stamp) return;
          try { fire(x); } catch (e) { process.emit('uncaughtException', e) || R.setImmediate(() => { throw e; }); }
        };
        if (peek()?.at <= now) await new Promise(resolve => process.nextTick(() => {
          invoke();
          R.setImmediate(resolve);
        }));
        else invoke();
      }
      await settle();
    }
    frozen = Math.max(frozen, to);
    if (databases.length) await tellDatabases();
    extra = monotonic() - R.hrb();
    skew = frozen - R.now(); seg(R.now(), skew); frozen = null; Object.assign(process.env, clockEnv());
    schedule();
    return fired;
  }

  let gc = null;
  try { require('node:v8').setFlagsFromString('--expose-gc'); gc = require('node:vm').runInNewContext('gc'); } catch {}

  process.on('uncaughtExceptionMonitor', (e, origin) => event('crash', { origin, message: String((e && e.stack) || e).slice(0, 1500) }));

  Module.syncBuiltinESMExports && Module.syncBuiltinESMExports();

  ctl = new net.Socket();
  R.connect.call(ctl, addr);
  let buf = '';
  ctl.setEncoding('utf8');
  ctl.on('connect', () => { ctlReady = true; R.write.call(ctl, JSON.stringify({ type: 'hello', pid: process.pid, main: isMainThread, argv: process.argv.slice(1, 3) }) + '\n'); for (const s of backlog.splice(0)) R.write.call(ctl, s); ctl.unref(); });
  ctl.on('error', () => {});
  ctl.on('close', () => process.exit(1)); // Day365 is gone. An app on a clock that nobody moves must not live on.
  ctl.on('data', async (d) => {
    buf += d; let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
      if (m.cmd === 'advance') { const fired = await advance(m.to); send({ type: 'done', re: m.id, fired, at: vnow() }); }
      if (m.cmd === 'stats') { if (m.gc && gc) { gc(); gc(); } send({ type: 'done', re: m.id, heap: process.memoryUsage().heapUsed, timers: live, at: vnow() }); }
    }
  });
}
