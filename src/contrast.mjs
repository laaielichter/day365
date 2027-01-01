import { isDeepStrictEqual as same } from 'node:util';
import { after, moment } from './clock.mjs';
import { journey, planJourney } from './journey.mjs';
import { launch } from './runner.mjs';
import { runSteps } from './steps.mjs';
import { read, validPointer } from './pointer.mjs';

export const experiment = {
  type:'object', additionalProperties:false, required:['journey','jump','alternative','fields'],
  properties:{
    journey,
    jump:{type:'integer', minimum:2, maximum:15, description:'One-based by step between two GETs of the same path.'},
    alternative:{type:'string', description:'Different elapsed duration, e.g. 61m.'},
    fields:{type:'array', minItems:1, maxItems:8, uniqueItems:true,
      items:{type:'string', maxLength:128}, description:'Scalar JSON pointers to compare on the repeated GET.'},
  },
};

const order = ['A','B','B','A'];
const schema = 'day365.contrast.v1';
const fixed = by => typeof by === 'string' && /^\d+[mhdw]$/.test(by) ? after(0,by,'UTC') : NaN;
const get = a => a?.path && a.body === undefined && (a.method ?? 'GET').toUpperCase() === 'GET';

function prepare(input) {
  if (!input || Object.keys(input).some(k => !Object.hasOwn(experiment.properties,k))) throw new Error('INVALID_EXPERIMENT');
  const { journey:A, jump, alternative, fields } = input;
  const control = planJourney(A);
  if (A.zones.length !== 1 || A.steps.length > 16 || !Number.isInteger(jump) || jump < 2 || jump >= A.steps.length)
    throw new Error('Use one zone, at most 16 steps and a jump between two GETs');
  if (!Array.isArray(fields) || !fields.length || fields.length > 8 || new Set(fields).size !== fields.length ||
      fields.some(f => !validPointer(f) || f.length > 128)) throw new Error('Use 1 to 8 distinct JSON pointers');
  const before = A.steps[jump - 2], afterJump = A.steps[jump], original = A.steps[jump - 1].by;
  if (!get(before) || !get(afterJump) || before.path !== afterJump.path || !same(before.headers,afterJump.headers))
    throw new Error('Bracket the jump with GETs using the same path and headers');
  if (!fixed(original) || !fixed(alternative) || fixed(original) === fixed(alternative))
    throw new Error('Choose two distinct positive elapsed jumps in m, h, d or w');
  const B = { ...A, steps:A.steps.map((a,i) => i === jump-1 ? {by:alternative} : a) };
  const variant = planJourney(B);
  for (const spec of [A,B]) {
    const total = spec.steps.reduce((n,a) => a.path ? n : n + fixed(a.by),0);
    if (!(total <= 370 * 864e5)) throw new Error('Use only fixed jumps totaling at most 370 days');
  }
  const watched = A.steps.map(a => !!(get(a) && a.path === before.path && same(a.headers,before.headers)));
  const plan = {
    schema, jump, order, zone:A.zones[0], fields, requests:control.requests * 4,
    schedule:control.plans[0].schedule.map((row,i) => ({
      step:i+1, method:row.method, observed:watched[i], A:row.now, B:variant.plans[0].schedule[i].now,
    })),
  };
  return { A, B, watched, plan };
}

export const planContrast = input => prepare(input).plan;

function scalar(json,pointer) {
  const value = read(json,pointer);
  if (typeof value === 'string' && value.length > 4096 || value !== null && typeof value === 'object')
    throw new Error('Use scalar fields of at most 4096 characters');
  return value;
}

// Durations, process IDs and absolute sample times naturally vary. Compare
// only observed request order, selected values and assertion outcomes.
const signature = run => run.trace.map(({step,status,error,field,values}) => ({step,status,error,field,values}));
export function classify(plan, runs) {
  const [a,b,b2,a2] = runs.map(signature);
  const {jump,fields} = plan;
  const evidence = runs.map(({arm,trace,limited}) => ({
    arm, limited, through:trace.length, untested:plan.schedule.length-trace.length,
    trace:trace.map(({step,now,status,error,field}) => ({
      step, now, status, field:field?.slice(0,128),
      error:error && (status === 0 ? 'REQUEST_FAILED' : error.slice(0,128)),
    })),
  }));
  const result = (code,extra={}) => ({schema,code,ok:['SAME','DIFFERENCE'].includes(code),jump,evidence,...extra});
  if (runs.some(r=>r.limited)) return result('INCOMPLETE_CLOCK');
  if (!same(a,a2) || !same(b,b2)) return result('UNSTABLE');
  if (!same(a.slice(0,jump-1),b.slice(0,jump-1))) return result('PREFIX_MISMATCH');
  if (a.at(-1)?.error) return result('CONTROL_FAILED');
  const failed = b.at(-1)?.error;
  if (failed && !b.at(-1).status) return result('INCOMPLETE_RUN');
  const elapsed = runs.map(({trace}) => Date.parse(trace[jump].now) - Date.parse(trace[jump-2].now));
  const later = Date.parse(plan.schedule[jump].B) > Date.parse(plan.schedule[jump].A);
  const gap = later ? Math.min(elapsed[1],elapsed[2]) - Math.max(elapsed[0],elapsed[3])
    : Math.min(elapsed[0],elapsed[3]) - Math.max(elapsed[1],elapsed[2]);
  if (!(gap > 2000)) return result('OVERLAPPING_WINDOWS');
  const initial = a[jump-2].values;
  if (initial.some(v=>v === undefined)) return result('MISSING_BASELINE');
  const changes = [];
  for (let i=jump; i<b.length; i++) {
    const left = a[i], right = b[i];
    const changed = fields.filter((_,k)=>!same(left.values?.[k],right.values?.[k]));
    if (changed.length || left.status !== right.status || right.error) {
      changes.push({step:i+1,fields:changed,statusChanged:left.status !== right.status});
    }
  }
  const sampled = a.filter(r=>r.values);
  const stableInControl = fields.filter((_,k)=>sampled.every(r=>same(r.values[k],initial[k])));
  const missing = b.some(r=>r.values?.includes(undefined)) || a.some(r=>r.values?.includes(undefined));
  const code = failed ? 'REGRESSION' : missing ? 'MISSING_FIELD' : changes.length ? 'DIFFERENCE' : 'SAME';
  return result(code,{elapsedMs:elapsed, changes, firstDifference:changes[0]?.step, stableInControl,
    controlSamples:sampled.map(r=>r.step)});
}

export async function contrast(options,input,session,progress,cancelled) {
  const {A,B,watched,plan} = prepare(input);
  const deadline = performance.now() + 120000;
  function check() {
    if (cancelled()) throw new Error('CONTRAST_CANCELLED');
    if (performance.now() >= deadline) throw new Error('CONTRAST_TIMEOUT');
  }
  const runs = [], tz = plan.zone, start = moment(A.start,0,tz);
  for (const arm of order) {
    check();
    const spec = arm === 'A' ? A : B;
    const app = await launch({...options,tz,start,days:370});
    try {
      if (app.rec.tz !== tz) throw new Error('ZONE_MISMATCH');
      const s = session(app), values = [];
      s.observe = (response,index) => {
        if (watched[index]) {
          const json = response.json;
          values[index] = plan.fields.map(field=>scalar(json,field));
        }
      };
      const run = await runSteps(s,spec,message=>{
        check();
        progress(`${runs.length+1}/4 ${arm} · ${message}`);
      });
      app.check();
      const trace = run.results.map((row,i)=>({...row,step:i+1,values:values[i]}));
      const limited = !!app.rec.nativeClocks.length || app.rec.events.some(e=>['blocked','impatient'].includes(e.type));
      runs.push({arm,trace,limited});
    } finally { await app.stop(); }
  }
  check();
  return classify(plan,runs);
}
