import { isDeepStrictEqual } from 'node:util';
import { moment, offset, show } from './clock.mjs';
import { launch } from './runner.mjs';

export const edges = ['month-end', 'feb-end', 'leap-day', 'new-year', 'clock-forward', 'clock-back'];
const hour = 3600000;

function list(values, label, max) {
  if (!Array.isArray(values) || !values.length || values.length > max || values.some(v => typeof v !== 'string' || !v))
    throw new Error(`${label} needs 1 to ${max} non-empty strings`);
  return [...new Set(values)];
}

// Search by elapsed time, including half-hour shifts and southern hemisphere seasons.
function transitions(start, end, tz) {
  const found = {};
  let prev = offset(start - 1000, tz);
  for (let t = start; t < end + 24 * hour; t += 24 * hour) {
    const next = offset(t, tz);
    if (prev === next) continue;
    let lo = t - 24 * hour, hi = t;
    while (hi - lo > 1000) {
      const mid = Math.floor((lo + hi) / 2000) * 1000;
      if (offset(mid, tz) === prev) lo = mid; else hi = mid;
    }
    if (hi < end) found[next > prev ? 'clock-forward' : 'clock-back'] ??= hi;
    prev = next;
  }
  return found;
}

export function plan({ year = new Date().getUTCFullYear(), zones = ['UTC', 'Europe/Amsterdam', 'America/New_York'], cases = edges } = {}) {
  if (!Number.isInteger(year) || year < 1970 || year > 9998) throw new Error('year must be an integer from 1970 to 9998');
  const runs = [], skipped = [];
  for (const tz of list(zones, 'zones', 8)) {
    const date = (suffix, y = year) => moment(`${y}-${suffix}`, 0, tz);
    const times = { 'month-end': date('02-01'), 'feb-end': date('03-01'), 'new-year': date('01-01', year + 1),
      ...transitions(date('01-01'), date('01-01', year + 1), tz) };
    if (new Date(Date.UTC(year, 1, 29)).getUTCMonth() === 1) times['leap-day'] = date('02-29');
    for (const edge of list(cases, 'cases', edges.length)) {
      if (!edges.includes(edge)) throw new Error(`Unknown case ${edge}. Choose from ${edges.join(', ')}`);
      const at = times[edge];
      if (at === undefined) skipped.push({ tz, edge, reason: 'Does not occur this year' });
      else runs.push({ tz, edge, start: show(at - hour, tz), boundary: show(at, tz), end: show(at + hour, tz) });
    }
  }
  return { year, runs, skipped };
}

function read(value, pointer) {
  for (const part of pointer.slice(1).split('/')) {
    const key = part.replaceAll('~1', '/').replaceAll('~0', '~');
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) return undefined;
    value = value[key];
  }
  return value;
}

async function check(options, row, paths, fields) {
  const start = Date.parse(row.start), samples = [], failures = [], baseline = new Map();
  const app = await launch({ ...options, tz: row.tz, start, days: 1 });
  try {
    if (app.rec.tz !== row.tz) throw new Error(`App uses ${app.rec.tz} instead of ${row.tz}`);
    for (const delta of [0, hour, 2 * hour]) {
      if (delta) await app.advance(delta);
      for (const path of paths) {
        if (app.exited) break;
        const now = show(app.now(), row.tz);
        const r = await app.request('GET', path);
        samples.push({ now, path, status: r.status });
        if (r.status < 200 || r.status >= 300) failures.push({ now, path, status: r.status, error: r.error ?? 'Expected 2xx' });
        else if (fields.length) {
          const json = r.json;
          if (!delta) baseline.set(path, json);
          for (const field of fields) {
            const value = read(json, field);
            if (value === undefined) failures.push({ now, path, field, error: 'Missing JSON field' });
            else if (delta && baseline.has(path) && !isDeepStrictEqual(value, read(baseline.get(path), field)))
              failures.push({ now, path, field, error: 'Changed since first sample' });
          }
        }
      }
      if (app.exited) { failures.push({ error: 'App stopped', now: show(app.now(), row.tz) }); break; }
    }
    app.check();
    const blockedHosts = [...new Set(app.rec.events.filter(e => e.type === 'blocked').map(e => e.host))];
    return { ...row, ok: !failures.length, samples, failures, blockedHosts, databaseClockFiles: app.rec.nativeClocks };
  } finally { await app.stop(); }
}

export async function matrix(options, spec, progress) {
  const { year, runs, skipped } = plan(spec);
  if (!runs.length) throw new Error('No matching boundaries. Try another year or zone.');
  const paths = list(spec.probes ?? ['/'], 'probes', 8);
  const fields = spec.stable === undefined ? [] : list(spec.stable, 'stable', 12);
  if (paths.some(p => !/^\/(?!\/)/.test(p) || /[\s#]/.test(p))) throw new Error('Use local probe paths such as /account');
  if (fields.some(p => !p.startsWith('/') || /~(?![01])/.test(p))) throw new Error('Use JSON pointers such as /account/active');
  const results = [];
  for (const row of runs) {
    progress?.(`${results.length + 1}/${runs.length} ${row.tz} ${row.edge}`);
    const result = await check(options, row, paths, fields);
    if (!result.ok) result.retry = { year, zones: [row.tz], cases: [row.edge], probes: paths, stable: spec.stable };
    results.push(result);
  }
  const failed = results.filter(r => !r.ok).length;
  return { ok: !failed, year, total: results.length, failed, skipped, results };
}
