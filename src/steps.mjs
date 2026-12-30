import { isDeepStrictEqual } from 'node:util';
import { validateHeaderName, validateHeaderValue } from 'node:http';
import { after, moment } from './clock.mjs';
import { read, validPointer } from './pointer.mjs';

const path = { type: 'string', pattern: '^/(?!/)', description: 'Local path on the open app.' };
const field = { type: 'string', description: 'JSON pointer, e.g. /plan/active.' };
const by = { type: 'string', description: 'Elapsed time, e.g. 7d or 6h.' };
const properties = {
  path, field, method: { type: 'string' }, body: {}, headers: { type: 'object', additionalProperties: { type: 'string' } },
  status: { type: 'integer', minimum: 100, maximum: 599, description: 'Expected status. Default any 2xx.' },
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
  if (a.method !== undefined && !/^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/i.test(a.method)) throw new Error('Invalid method');
  if (a.status !== undefined && (!Number.isInteger(a.status) || a.status < 100 || a.status > 599)) throw new Error('Invalid status');
  if (a.field !== undefined && !validPointer(a.field)) throw new Error('Use a JSON pointer like /plan/active');
  if (Object.hasOwn(a, 'equals') && !a.field) throw new Error('equals needs field');
  if (a.headers !== undefined) {
    if (!a.headers || typeof a.headers !== 'object' || Array.isArray(a.headers)) throw new Error('Invalid headers');
    for (const [k,v] of Object.entries(a.headers)) {
      if (typeof v !== 'string') throw new Error('Header values must be strings');
      validateHeaderName(k); validateHeaderValue(k, v);
    }
  }
}

async function sample(s, a) {
  if (s.app.exited) throw new Error('The app has stopped.');
  const now = s.clock().now;
  const method = a.method ?? (a.body === undefined ? 'GET' : 'POST');
  const r = await s.app.request(method.toUpperCase(), a.path, { body: a.body, headers: { ...s.cookies(), ...a.headers } });
  s.jar.store(r.headers, s.app.now());
  s.mark();
  const result = { now, status: r.status };
  if (a.status === undefined ? r.status < 200 || r.status >= 300 : r.status !== a.status)
    result.error = r.error || `Expected ${a.status ?? '2xx'}`;
  else if (a.field) {
    const value = read(r.json, a.field);
    if (value === undefined) result.error = 'Missing JSON field';
    else if (Object.hasOwn(a, 'equals') && !isDeepStrictEqual(a.equals, value)) result.error = 'Unexpected JSON value';
    return { result, value };
  }
  return { result };
}

export async function runSteps(s, { steps }, progress) {
  if (!Array.isArray(steps) || !steps.length || steps.length > 64) throw new Error('Give 1 to 64 steps');
  // Validate the entire sequence before sending even the first POST.
  let at = s.app.now();
  for (const a of steps) {
    if (!a || typeof a !== 'object' || Array.isArray(a)) throw new Error('Invalid step');
    if (Object.hasOwn(a, 'path')) {
      if (Object.keys(a).some(k => !Object.hasOwn(properties, k))) throw new Error('Unknown request option');
      validateRequest(a);
    } else {
      if (Object.keys(a).length !== 1 || typeof (a.to ?? a.by) !== 'string') throw new Error('Use path, by or to per step');
      const end = a.to !== undefined ? moment(a.to, at, s.rec.tz) : after(at, a.by, s.rec.tz);
      if (!(end > at && end - at <= 3700 * 864e5)) throw new Error('Travel must advance by at most ten years');
      at = end;
    }
  }
  const results = [];
  for (const a of steps) {
    progress(`Step ${results.length + 1}/${steps.length}`);
    let row;
    if (a.path) row = (await sample(s, a)).result;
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
