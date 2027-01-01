import { checkpoint, restore } from './checkpoint.mjs';
import { createHash } from 'node:crypto';
import { moment, show } from './clock.mjs';
import { planSteps, runSteps, steps } from './steps.mjs';
import { launch } from './runner.mjs';

export const journey = {
  type: 'object', required: ['start', 'zones', 'steps'], additionalProperties: false,
  properties: {
    start: { type: 'string', description: 'Explicit ISO date or date-time. Local to each zone unless an offset is supplied.' },
    zones: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 8, uniqueItems: true },
    steps,
  },
};

export function planJourney(spec) {
  if (!spec || typeof spec !== 'object' || Object.keys(spec).some(k => !Object.hasOwn(journey.properties, k)))
    throw new Error('A journey contains only start, zones and steps');
  const { start, zones, steps } = spec;
  if (typeof start !== 'string' || !/^\d{4}-\d\d-\d\d/.test(start) ||
      !Number.isFinite(Date.parse(start.slice(0, 10))) || new Date(start.slice(0, 10)).toISOString().slice(0, 10) !== start.slice(0, 10))
    throw new Error('Use an explicit valid start date like 2028-02-28T12:00');
  if (!Array.isArray(zones) || !zones.length || zones.length > 8 || new Set(zones).size !== zones.length ||
      zones.some(z => typeof z !== 'string' || !z)) throw new Error('Choose 1 to 8 distinct time zones');
  const plans = zones.map(tz => {
    const ms = moment(start, 0, tz);
    const local = show(ms, tz, true);
    if (!/(Z|[+-]\d\d:?\d\d)$/i.test(start) && !local.startsWith(start.replace(' ', 'T').split('.')[0]))
      throw new Error(`Start time does not exist in ${tz}. Specify a UTC offset or another time.`);
    const schedule = planSteps(steps, ms, tz);
    if (!schedule.some(s => s.method)) throw new Error('Include at least one request in the journey');
    return { tz, start: local, schedule };
  });
  const writes = plans[0].schedule.flatMap((s, i) =>
    s.method && !['GET', 'HEAD', 'OPTIONS'].includes(s.method) ? [i + 1] : []);
  return { plans, writes, requests: plans.reduce((n, p) => n + p.schedule.filter(s => s.method).length, 0) };
}

export async function runJourney(options, spec, makeSession, progress, { resume, maxZones = 8 } = {}) {
  // Validate every zone before starting an app or issuing a write.
  if (!Number.isInteger(maxZones) || maxZones < 1 || maxZones > 8) throw new Error('INVALID_ZONE_LIMIT');
  const { plans } = planJourney(spec);
  // Bind even hidden inputs (queries, credentials, expectations) to coverage.
  // Keep the worktree path out so a fix can run in a separate checkout.
  const { cwd, tz: ignored, ...settings } = options;
  const fingerprint = createHash('sha256').update(JSON.stringify([spec, plans, settings])).digest('hex');
  const results = resume === undefined ? [] : restore(resume, fingerprint, spec);
  const resumedZones = results.map(row => row.tz);
  for (const { tz } of plans.slice(results.length, results.length + maxZones)) {
    progress(`Starting ${tz}`);
    const app = await launch({ ...options, tz, start: moment(spec.start, 0, tz), days: 3700 });
    try {
      if (app.rec.tz !== tz) throw new Error(`App uses ${app.rec.tz} instead of ${tz}`);
      const run = await runSteps(makeSession(app), spec, state => progress(`${tz} · ${state}`));
      app.check();
      const last = run.results.at(-1);
      const blockedHosts = [...new Set(app.rec.events.filter(e => e.type === 'blocked').map(e => e.host))];
      results.push({ tz, ok: run.ok, completed: run.results.length - (run.ok ? 0 : 1), now: last.now,
        ...(!run.ok ? { failedStep: run.failedStep, failure: last } : {}),
        trace: run.results.map(({ now, status }) => ({ now, status })),
        blockedHosts, databaseClockFiles: app.rec.nativeClocks });
    } finally { await app.stop(); }
  }
  const retryZones = results.filter(r => !r.ok).map(r => r.tz);
  const report = { schema: 'day365.journey.v1', fingerprint, steps: spec.steps.length,
    ok: !retryZones.length, results, retryZones };
  if (results.length < plans.length) return checkpoint(report, spec.zones);
  return resumedZones.length ? { ...report, schema:'day365.resumed.v1', resumedZones } : report;
}
