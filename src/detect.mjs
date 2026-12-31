const DAY = 864e5;
const sig = (l) => l.replace(/\x1b\[[0-9;]*m/g, '').replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, '#').replace(/\b[0-9a-f]{12,}\b/gi, '#').replace(/\d+/g, '#').trim().slice(0, 160);
const bad = /\b(error|exception|fatal|unhandled|failed|failure|expired|invalid|cannot|ECONN\w*|ENO\w+|E[A-Z]{4,}|RangeError|TypeError)\b/i;
/** "at x (file:line:column)" -> "file:line" */
function ending(where) {
  const p = (where ?? '').split(/[\s()]/).filter(Boolean).at(-1)?.split(':') ?? [], number = (x) => x !== '' && Number.isInteger(+x);
  if (p.length > 2 && number(p.at(-1)) && number(p.at(-2))) p.pop();
  return p.length > 1 && number(p.at(-1)) ? p.join(':') : undefined;
}

/** The first line of the app itself in a stack trace, as file:line. */
export function place(lines, work) {
  const roots = [work, work?.replace(/\\/g, '/')].filter(Boolean); let py = null;
  for (const l of lines) {
    const m = /File "([^"]+)", line (\d+)/.exec(l) ?? /(?:\(|at (?:async )?)(?:file:\/\/)?\/?((?:[A-Za-z]:)?[^\s()]*?):(\d+)(?::\d+)?\)?\s*$/.exec(l) ?? /^\s*(?:file:\/\/)?(\/\S+?):(\d+)(?::\d+)?$/.exec(l);
    if (!m) continue;
    const file = roots.reduce((f, r) => (f.startsWith(r) ? f.slice(r.length + 1) : f.startsWith(r.slice(1)) ? f.slice(r.length) : f), m[1]);
    if (file === m[1] || /(^|[\\/])(node_modules|site-packages)[\\/]/.test(file)) continue;
    if (!/File "/.test(l)) return `${file}:${m[2]}`;
    py = `${file}:${m[2]}`; // Python prints the last call at the end
  }
  return py;
}
const dateOf = (r, day) => new Date(r.start + day * DAY).toISOString().slice(0, 10);
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };
function aligned(a,b) {
  return a.length === b?.length && a.every((row,i) => row.day === b[i].day);
}

function diskGrowth(files) {
  const groups = new Map();
  for (const [file,size] of Object.entries(files.at(-1).sizes)) {
    const key = file.replace(/\d+/g, '#');
    const g = groups.get(key) ?? {a:0, b:0, n:0};
    g.b += size;
    g.n++;
    groups.set(key,g);
  }
  for (const [file,size] of Object.entries(files[1].sizes)) {
    const g = groups.get(file.replace(/\d+/g, '#'));
    if (g) g.a += size;
  }
  return groups;
}

function slowdown(samples) {
  if (samples.length < 20) return;
  const a = median(samples.slice(1,11).map(p=>p.ms));
  const b = median(samples.slice(-10).map(p=>p.ms));
  if (b > a*5 && b > 50) return {a,b};
}

/** Turn raw recordings into findings. The control run (same load, no time passing) removes load-only noise. */
export function analyse(r, control) {
  const out = [];
  const add = (level, kind, day, title, detail, where) => out.push({ level, kind, day, date: dateOf(r, day), title, ...(where ? { where } : {}), ...(detail ? { detail } : {}) });
  // What the app itself said on that day, if it says so only then.
  const usual = new Set(r.logs.filter((l) => l.day === 0).map((l) => sig(l.line)));
  const said = (day) => { const l = r.logs.filter((x) => x.day === day && !usual.has(sig(x.line))).map((x) => x.line.replace(/\x1b\[[0-9;]*m/g, '')); return { text: l.filter((x) => bad.test(x)).slice(0, 3).join('\n') || undefined, where: place(l, r.work) }; };

  if (r.exited) add(control?.exited ? 'info' : 'break', 'exit', r.exited.day, `the app stopped (exit code ${r.exited.code ?? r.exited.signal})`, r.logs.filter((l) => l.s === 'stderr').slice(-6).map((l) => l.line).join('\n'), said(r.exited.day).where);

  const cCrash = new Set((control?.events || []).filter((e) => e.type === 'crash').map((e) => sig(e.message.split('\n')[0])));
  const seen = new Set();
  for (const e of r.events) {
    if (e.type === 'crash') { const k = sig(e.message.split('\n')[0]); if (!seen.has(k) && !cCrash.has(k)) { seen.add(k); add('break', 'crash', e.day, `uncaught ${e.message.split('\n')[0]}`, e.message, place(e.message.split('\n'), r.work)); } }
    if (e.type === 'overflow') add('break', 'timer-overflow', e.day, `a ${(e.ms / DAY).toFixed(1)}-day timer fires after 1 ms instead (Node limit is 24.8 days)`, e.where, place([`at ${e.where}`], r.work) ?? ending(e.where));
  }

  // Never suppress a resource signal on the strength of a partial control.
  const matched = !!control && !r.exited && !control.exited && r.days === control.days &&
    r.routeDigest === control.routeDigest &&
    Number.isInteger(r.requests) && r.requests === control.requests && aligned(r.probes,control.probes) &&
    r.probes.every((p,i) => p.path === control.probes[i].path && p.status === control.probes[i].status);
  // probes: status that was fine at the start and changed later
  const byPath = Map.groupBy ? Map.groupBy(r.probes, (p) => p.path) : r.probes.reduce((m, p) => m.set(p.path, [...(m.get(p.path) || []), p]), new Map());
  for (const [path, ps] of byPath) {
    const first = ps[0].status, chg = ps.find((p) => p.status !== first);
    const cChg = control?.probes.find((p) => p.path === path && p.status !== first);
    if (chg && !cChg) { const n = ps.filter((p) => p.status !== first).length, s = said(chg.day); add(chg.status >= 500 || chg.status === 0 ? 'break' : 'warn', 'status', chg.day, `GET ${path} answers ${chg.status || chg.error} instead of ${first} (${n === ps.length - ps.indexOf(chg) ? 'and never recovers' : `${n} of ${ps.length} days`})`, s.text, s.where); }
    const slower = slowdown(ps);
    if (slower) {
      const {a,b} = slower;
      const load = matched && slowdown(control.probes.filter(p => p.path === path));
      if (!load || load.b - load.a < b - a)
        add('warn', 'slow', ps.at(-1).day, `GET ${path} went from ${a.toFixed(0)} ms to ${b.toFixed(0)} ms`);
    }
  }

  // promises written by the user or the agent
  for (const [name, ps] of Object.entries(r.promises.reduce((m, p) => ((m[p.name] ??= []).push(p), m), {}))) add('break', 'promise', ps[0].day, `promise broken: ${name}`, `${ps[0].message}${ps.length > 1 ? ` (and on ${ps.length - 1} later days)` : ''}`);

  // schedulers: a daily job must run once per calendar day
  for (const j of r.events.filter((e) => e.type === 'job')) {
    const runs = r.events.filter((e) => e.type === 'run' && e.id === j.id && e.pid === j.pid);
    if (!runs.length) continue;
    const tz = j.tz || r.tz || Intl.DateTimeFormat().resolvedOptions().timeZone, per = new Map();
    const format = new Intl.DateTimeFormat('en-CA', {timeZone:tz});
    const localDay = ms => format.format(new Date(ms));
    for (const e of runs) { const d = localDay(e.at); per.set(d, (per.get(d) || 0) + 1); }
    if (per.size < r.days * 0.9 || median([...per.values()]) !== 1) continue;
    const odd = [];
    for (let d = 1; d < r.days; d++) { const k = localDay(r.start + d * DAY), n = per.get(k) || 0; if (n !== 1) odd.push([d, k, n]); }
    if (odd.length && odd.length <= 10) for (const [d, k, n] of odd) add('break', 'job', d, `daily job "${j.expr}" ran ${n} times on ${k}`, `${j.lib} at ${j.where}`, place([`at ${j.where}`], r.work) ?? ending(j.where));
  }

  // log lines that only appear once time has passed
  const cSig = new Set((control?.logs || []).map((l) => sig(l.line))), day0 = new Set(r.logs.filter((l) => l.day === 0).map((l) => sig(l.line)));
  const news = new Map();
  let trace = false; // the indented lines of a Python traceback say nothing on their own
  r.logs.forEach((l, i) => {
    if (/^\s*Traceback \(most recent/.test(l.line)) { trace = true; return; }
    if (trace && /^\s/.test(l.line)) return;
    const traced = trace; trace = false;
    if (l.day === 0 || !bad.test(l.line) || /^\s+at /.test(l.line)) return;
    const k = sig(l.line); if (cSig.has(k) || day0.has(k)) return;
    const n = news.get(k); if (n) { n.count++; return; }
    // Its stack: above it in Python, below it in Node.
    const near = []; for (let x = i + (traced ? -1 : 1); /^\s/.test(r.logs[x]?.line ?? '') && near.length < 60; x += traced ? -1 : 1) near[traced ? 'unshift' : 'push'](r.logs[x].line);
    news.set(k, { day: l.day, line: l.line, count: 1, where: place(near, r.work) });
  });
  for (const n of [...news.values()].slice(0, 15)) add('warn', 'log', n.day, `new error in the log: ${n.line.replace(/\x1b\[[0-9;]*m/g, '').slice(0, 200)}`, `${n.count} times this year, never on day 0`, n.where);

  // Skip two warm-up samples. Compare changes from each run's own baseline.
  const mb = n => (n / 1048576).toFixed(1) + ' MB';
  const trend = (stats, key) => {
    const values = stats.slice(2).map(s => s[key]);
    if (values.length < 6 || !values.every(Number.isFinite)) return;
    const first = values[0], last = values.at(-1);
    const ups = values.slice(1).filter((v,i) => v >= values[i]).length / (values.length - 1);
    return { first, last, ups, growth:last-first };
  };
  const sameStats = matched && aligned(r.stats, control.stats);
  for (const [key, kind, minimum, ratio, consistency] of [
    ['heap','memory',5*1048576,1.3,0.8], ['timers','timers',50,2,0.9],
  ]) {
    const year = trend(r.stats,key);
    const growing = t => t && t.ups > consistency && t.growth > minimum && t.last > t.first * ratio;
    if (!growing(year)) continue;
    const load = sameStats && trend(control.stats,key);
    if (growing(load) && load.growth >= year.growth) continue;
    const message = key === 'heap'
      ? `memory keeps growing: ${mb(year.first)} to ${mb(year.last)} after garbage collection`
      : `timers pile up: ${year.first} to ${year.last} active timers`;
    add('warn', kind, r.stats.at(-1).day, message, load ? `Control change in ${key}: ${load.growth}` : undefined);
  }
  if (r.files.length > 6) {
    const dirs = diskGrowth(r.files);
    const load = matched && aligned(r.files,control.files) ? diskGrowth(control.files) : new Map();
    const growing = g => g && g.b - g.a > 1048576 && g.b > g.a * 2;
    for (const [p,g] of [...dirs].sort((x,y) => y[1].b - x[1].b).slice(0,5)) {
      if (!growing(g)) continue;
      const c = load.get(p);
      if (growing(c) && c.b - c.a >= g.b - g.a) continue;
      add('info','disk',r.files.at(-1).day,`${p} grew from ${mb(g.a)} to ${mb(g.b)}${g.n > 1 ? ` in ${g.n} files` : ''}. Is that meant to be kept?`);
    }
  }
  const rank = { break: 0, warn: 1, info: 2 };
  return out.sort((a, b) => a.day - b.day || rank[a.level] - rank[b.level]);
}
