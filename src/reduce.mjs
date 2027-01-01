import { createHash } from 'node:crypto';
import { planJourney } from './journey.mjs';

const identity = spec => createHash('sha256').update(JSON.stringify(spec)).digest('hex');
function duration(by) {
  const match = /^(\d+)([mhdw])$/.exec(by);
  return match ? Number(match[1]) * ({m:1,h:60,d:1440,w:10080})[match[2]] : 0;
}
const signature = f => JSON.stringify([f.status, f.error, f.field]);

// A recipe contains indices into a trusted local file. No request values travel
// with it. Never take replacement requests from a report.
export function materialize(spec, recipe) {
  if (recipe?.source !== identity(spec) || recipe.schema !== 'day365.reduction.v1' ||
      !Array.isArray(recipe.keep) || !recipe.keep.length || recipe.keep.length > 64)
    throw new Error('RECIPE_MISMATCH');
  let previous = 0;
  const steps = recipe.keep.map(({ step, through, minutes, omit }) => {
    if (!Number.isInteger(step) || step <= previous || step > spec.steps.length) throw new Error('INVALID_STEP');
    previous = step;
    const a = { ...spec.steps[step - 1] };
    let available = duration(a.by);
    if (through !== undefined) {
      // Only fixed jumps may supply minutes. Omitted requests contribute none.
      if (!available || !Number.isInteger(through) || through <= step || through > spec.steps.length ||
          !duration(spec.steps[through - 1].by) || minutes === undefined) throw new Error('INVALID_RANGE');
      for (const x of spec.steps.slice(step, through)) {
        if (x.path) continue;
        if (!duration(x.by)) throw new Error('INVALID_RANGE');
        available += duration(x.by);
      }
      previous = through;
    }
    if (minutes !== undefined) {
      if (!Number.isInteger(minutes) || minutes < 1 || minutes > available)
        throw new Error('INVALID_MINUTES');
      a.by = minutes + 'm';
    }
    if (omit !== undefined) {
      const keys = Object.keys(a.body ?? {});
      if (!Array.isArray(omit) || omit.length > 32 || !a.body || typeof a.body !== 'object' ||
          Array.isArray(a.body) || omit.some(i => !Number.isInteger(i) || i < 0 || i >= keys.length))
        throw new Error('INVALID_OMISSION');
      a.body = { ...a.body };
      for (const i of omit) delete a.body[keys[i]];
    }
    return a;
  });
  const result = { ...spec, steps };
  planJourney(result);
  return result;
}

export async function reduce(spec, run, budget = 16, cancelled = () => false) {
  planJourney(spec);
  if (spec.zones.length !== 1 || !Number.isInteger(budget) || budget < 2 || budget > 32)
    throw new Error('Choose one zone and 2 to 32 runs');
  const until = performance.now() + 120000;
  let runs = 0;
  const check = () => {
    if (cancelled()) throw new Error('REDUCTION_CANCELLED');
    if (performance.now() >= until) throw new Error('REDUCTION_TIMEOUT');
  };
  const trial = async journey => {
    check();
    runs++;
    const [row] = (await run(journey, check)).results;
    check();
    return row;
  };
  const original = await trial(spec);
  if (original.ok) return { ok:false, code:'NO_FAILURE', runs };
  if (!original.failure.status) return { ok:false, code:'NOT_HTTP_FAILURE', runs };
  const matches = (row, length) => row.failedStep === length &&
    signature(row.failure) === signature(original.failure);
  const recipe = { schema:'day365.reduction.v1', source:identity(spec),
    keep:spec.steps.slice(0, original.failedStep).map((_, i) => ({step:i+1})) };
  // Removing the unexecuted suffix may invalidate a paired stable check.
  try { materialize(spec, recipe); } catch { return { ok:false, code:'PAIRED_CHECK', runs }; }
  const attempt = async keep => {
    let candidate;
    try { candidate = materialize(spec, { ...recipe, keep }); } catch { return false; }
    if (!matches(await trial(candidate), keep.length)) return false;
    recipe.keep = keep;
    return true;
  };
  // Retain the original failing request. Reserve a fresh process for confirmation.
  const room = () => runs + 1 < budget;
  for (let i = recipe.keep.length - 2; i >= 0 && room(); i--)
    await attempt(recipe.keep.filter((_, n) => n !== i));
  // Eliminating a GET may leave two jumps together. Combining them can
  // change scheduling, so always try the combined version in a fresh app.
  const length = item => item.minutes ?? duration(spec.steps[item.step - 1].by);
  for (let i = 0; i + 1 < recipe.keep.length && room();) {
    const pair = recipe.keep.slice(i, i + 2);
    const [left, right] = pair.map(length);
    if (left && right) {
      const keep = recipe.keep.slice();
      keep.splice(i, 2, { step:pair[0].step, through:pair[1].step, minutes:left + right });
      if (await attempt(keep)) continue;
    }
    i++;
  }
  for (let i = 0; i < recipe.keep.length && room(); i++) {
    const a = spec.steps[recipe.keep[i].step - 1];
    const replace = patch => attempt(recipe.keep.map((x, n) => n === i ? { ...x, ...patch } : x));
    if (a.body && typeof a.body === 'object' && !Array.isArray(a.body)) {
      for (let k = 0; k < Math.min(32, Object.keys(a.body).length) && room(); k++)
        await replace({ omit:[...(recipe.keep[i].omit ?? []), k] });
    }
    let low = 0, high = length(recipe.keep[i]);
    while (high - low > 1 && room()) {
      const minutes = Math.floor((low + high) / 2);
      if (await replace({ minutes })) high = minutes;
      else low = minutes;
    }
  }
  const confirmed = await trial(materialize(spec, recipe));
  return matches(confirmed, recipe.keep.length)
    ? { ok:true, code:'REPRODUCED', runs, failedStep:original.failedStep, recipe }
    : { ok:false, code:'NOT_REPEATABLE', runs };
}
