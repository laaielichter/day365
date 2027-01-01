import { isDeepStrictEqual } from 'node:util';
import { validateHeaderName, validateHeaderValue } from 'node:http';
import { after, moment, show, offset } from './clock.mjs';
import { read, validPointer } from './pointer.mjs';

const path = { type: 'string', pattern: '^/(?!/)', description: 'Local path on the open app.' };
const field = { type: 'string', description: 'JSON pointer, e.g. /plan/active.' };
const by = { type: 'string', description: 'Elapsed time, e.g. 7d or 6h.' };
const properties = {
  path, field, method: { type: 'string' }, body: {}, headers: { type: 'object', additionalProperties: { type: 'string' } },
  status: { type: 'integer', minimum: 100, maximum: 599, description: 'Expected status. Default any 2xx.' },
  expect: { type: 'object', additionalProperties: true, description: 'JSON pointers mapped to expected values, all checked on one response.' },
  stable: { type: 'array', items: { type: 'string' }, description: 'Compare each JSON pointer with its first stable check on this GET path in this sequence.' },
  delta: { type: 'object', minProperties: 1, maxProperties: 32, description: 'Numeric change since the preceding delta check on this GET path and pointer. First sample establishes the baseline.',
    additionalProperties: { type: 'object', minProperties: 1, additionalProperties: false,
      properties: { min: { type: 'number' }, max: { type: 'number' } } } },
  clock: { type: 'object', minProperties: 1, maxProperties: 32, description: 'Epoch millisecond fields mapped to maximum skew in ms from the simulated request window.',
    additionalProperties: { type: 'integer', minimum: 0 } },
  equals: { description: 'Expected JSON value at field, including false or null.' },
};
export const steps = { type: 'array', minItems: 1, maxItems: 64, items: { oneOf: [
  { type: 'object', properties, required: ['path'], additionalProperties: false },
  { type: 'object', properties: { by }, required: ['by'], additionalProperties: false },
  { type: 'object', properties: { to: { type: 'string' } }, required: ['to'], additionalProperties: false },
] } };
export const watch = { path, field, by, step: { type: 'string', description: 'Fixed interval, at least 1m. Default 1h. Maximum 2000 intervals.' } };

function validateRequest(a) {
  if (typeof a.path !== 'string' || !/^\/(?!\/)[!-~]*$/.test(a.path) || a.path.includes('#')) throw new Error('Use a local path like /account');
  if (a.method !== undefined && (typeof a.method !== 'string' || !/^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/i.test(a.method))) throw new Error('Invalid method');
  if (a.status !== undefined && (!Number.isInteger(a.status) || a.status < 100 || a.status > 599)) throw new Error('Invalid status');
  if (a.field !== undefined && !validPointer(a.field)) throw new Error('Use a JSON pointer like /plan/active');
  if (Object.hasOwn(a, 'equals') && !a.field) throw new Error('equals needs field');
  if (a.expect !== undefined) {
    if (!a.expect || typeof a.expect !== 'object' || Array.isArray(a.expect) ||
        !Object.keys(a.expect).length || !Object.keys(a.expect).every(validPointer))
      throw new Error('expect needs a map of JSON pointers to expected values');
  }
  if (a.stable !== undefined) {
    if (!Array.isArray(a.stable) || !a.stable.length || !a.stable.every(validPointer) || a.body !== undefined || (a.method ?? 'GET').toUpperCase() !== 'GET')
      throw new Error('stable needs a list of JSON pointers on a GET without a body');
  }
  for (const kind of ['clock', 'delta']) {
    const rules = a[kind];
    if (rules === undefined) continue;
    if (!rules || typeof rules !== 'object' || Array.isArray(rules) ||
        !Object.keys(rules).length || Object.keys(rules).length > 32 || !Object.keys(rules).every(validPointer))
      throw new Error(`${kind} needs 1 to 32 JSON pointers`);
    for (const rule of Object.values(rules)) {
      if (kind === 'clock') {
        if (!Number.isSafeInteger(rule) || rule < 0) throw new Error('clock requires a nonnegative millisecond tolerance');
      } else if (a.body !== undefined || (a.method ?? 'GET').toUpperCase() !== 'GET' ||
          !rule || typeof rule !== 'object' || Array.isArray(rule) || !Object.keys(rule).length ||
          Object.entries(rule).some(([k,v]) => !['min','max'].includes(k) || !Number.isFinite(v)) || rule.min > rule.max)
        throw new Error('delta requires min or max on a GET without a body');
    }
  }
  if (a.headers !== undefined) {
    if (!a.headers || typeof a.headers !== 'object' || Array.isArray(a.headers)) throw new Error('Invalid headers');
    for (const [k,v] of Object.entries(a.headers)) {
      if (typeof v !== 'string') throw new Error('Header values must be strings');
      validateHeaderName(k); validateHeaderValue(k, v);
    }
  }
}

async function sample(s, a, saved, index) {
  if (s.app.exited) throw new Error('The app has stopped.');
  const start = s.app.now(), now = s.clock().now;
  const method = a.method ?? (a.body === undefined ? 'GET' : 'POST');
  const r = await s.app.request(method.toUpperCase(), a.path, { body: a.body, headers: { ...s.cookies(), ...a.headers } });
  const end = s.app.now();
  s.jar.store(r.headers, end);
  s.mark();
  const result = { now, status: r.status };
  s.observe?.(r, index);
  if (a.status === undefined ? r.status < 200 || r.status >= 300 : r.status !== a.status)
    result.error = r.error || `Expected ${a.status ?? '2xx'}`;
  else if (a.field || a.expect || a.stable || a.delta || a.clock) {
    const json = r.json;
    const checks = Object.entries(a.expect ?? {});
    if (a.field) checks.unshift([a.field, a.equals]);
    for (const [pointer, expected] of checks) {
      const actual = read(json, pointer);
      if (actual === undefined || (expected !== undefined && !isDeepStrictEqual(expected, actual))) {
        result.field = pointer;
        result.error = actual === undefined ? 'Missing JSON field' : 'Unexpected JSON value';
        return { result };
      }
    }
    for (const pointer of a.stable ?? []) {
      const key = JSON.stringify([a.path, pointer]), actual = read(json, pointer);
      if (actual === undefined || (saved.has(key) && !isDeepStrictEqual(saved.get(key), actual))) {
        result.field = pointer;
        result.error = actual === undefined ? 'Missing JSON field' : 'Changed JSON value';
        return { result };
      }
      if (!saved.has(key)) saved.set(key, actual);
    }
    for (const [pointer, tolerance] of Object.entries(a.clock ?? {})) {
      const ms = read(json, pointer);
      if (!Number.isSafeInteger(ms) || ms < start - tolerance || ms > end + tolerance)
        return { result: { ...result, field: pointer, error: 'Clock outside request window', code: 'CLOCK_SKEW' } };
    }
    for (const [pointer, { min, max }] of Object.entries(a.delta ?? {})) {
      const key = JSON.stringify(['delta', a.path, pointer]), value = read(json, pointer);
      if (!Number.isFinite(value))
        return { result: { ...result, field: pointer, error: 'Expected finite number', code: 'DELTA_TYPE' } };
      const change = value - saved.get(key);
      if (saved.has(key) && (change < min || change > max))
        return { result: { ...result, field: pointer, error: 'Change outside bounds', code: 'DELTA_RANGE' } };
      saved.set(key, value);
    }
    return { result, value: a.field ? read(json, a.field) : undefined };
  }
  return { result };
}

export function planSteps(steps, at, tz) {
  if (!Array.isArray(steps) || !steps.length || steps.length > 64) throw new Error('Give 1 to 64 steps');
  // Validate the entire sequence before sending even the first POST.
  const schedule = [], uses = new Map();
  for (const a of steps) {
    if (!a || typeof a !== 'object' || Array.isArray(a)) throw new Error('Invalid step');
    if (Object.hasOwn(a, 'path')) {
      if (Object.keys(a).some(k => !Object.hasOwn(properties, k))) throw new Error('Unknown request option');
      validateRequest(a);
      for (const pointer of new Set(a.stable)) {
        const key = JSON.stringify([a.path, pointer]);
        uses.set(key, (uses.get(key) ?? 0) + 1);
      }
      for (const pointer of Object.keys(a.delta ?? {})) {
        const key = JSON.stringify(['delta', a.path, pointer]);
        uses.set(key, (uses.get(key) ?? 0) + 1);
      }
      schedule.push({ now: show(at, tz, true), method: (a.method ?? (a.body === undefined ? 'GET' : 'POST')).toUpperCase(), path: a.path.split('?')[0] });
    } else {
      if (Object.keys(a).length !== 1 || typeof (a.to ?? a.by) !== 'string') throw new Error('Use path, by or to per step');
      const end = a.to !== undefined ? moment(a.to, at, tz) : after(at, a.by, tz);
      if (!(end > at && end - at <= 3700 * 864e5)) throw new Error('Travel must advance by at most ten years');
      if (!Number.isSafeInteger(end)) throw new Error('Use whole milliseconds');
      const elapsedMs = end - at;
      const offsetChangeMinutes = offset(end, tz) - offset(at, tz);
      at = end;
      schedule.push({ now: show(at, tz, true), travel: true, elapsedMs, offsetChangeMinutes });
    }
  }
  if ([...uses.values()].includes(1)) throw new Error('Repeat each stable or delta pointer on at least two GET steps with the same path');
  return schedule;
}

export async function runSteps(s, { steps }, progress) {
  planSteps(steps, s.app.now(), s.rec.tz);
  const results = [], saved = new Map();
  for (const a of steps) {
    progress(`Step ${results.length + 1}/${steps.length}`);
    let row;
    if (a.path) row = (await sample(s, a, saved, results.length)).result;
    else {
      const r = await s.travel(a);
      row = { now: r.now };
      if (!r.arrived || r.problems.length || s.app.exited) row.error = r.problems[0]?.kind ?? 'Travel stopped';
    }
    results.push(row);
    if (row.error) return { ok: false, failedStep: results.length, results };
  }
  return { ok: true, results };
}

export async function watchField(s, a, progress) {
  validateRequest(a);
  if (!validPointer(a.field)) throw new Error('Use a JSON pointer like /plan/active');
  const start = s.app.now(), end = after(start, a.by, s.rec.tz);
  const step = after(0, a.step ?? '1h', 'UTC');
  if (!(end > start && end - start <= 3700 * 864e5 && step >= 60000 && Number.isFinite(step)) || /(?:mo|months?|years?|\dy)$/i.test(String(a.step ?? '').trim().replace(/\s/g, '')))
    throw new Error('Give a positive duration up to ten years and a fixed step of at least one minute');
  const count = Math.ceil((end - start) / step);
  if (count > 2000) throw new Error('More than 2000 intervals. Increase step.');
  let baseline, lastGood;
  for (let i = 0; i <= count; i++) {
    if (i) {
      const target = Math.min(start + i * step, end);
      s.app.day = Math.floor((target - s.rec.start) / 864e5);
      await s.app.advance(target - s.rec.start);
      if (s.app.exited) return { ok: false, samples: i, lastGood, firstBad: { now: s.clock().now, error: 'App stopped' } };
    }
    const { result, value } = await sample(s, a);
    if (!i) baseline = value;
    if (!result.error && !isDeepStrictEqual(baseline, value)) result.error = 'Changed JSON value';
    if (result.error) return { ok: false, samples: i + 1, lastGood, firstBad: result };
    lastGood = result;
    if (i % Math.ceil(count / 20) === 0) progress(`Sample ${i + 1}/${count + 1}`);
  }
  return { ok: true, samples: count + 1, lastGood };
}
