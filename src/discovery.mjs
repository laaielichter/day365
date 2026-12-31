import { plan } from './matrix.mjs';
import { planJourney } from './journey.mjs';

const targets = {
  'month-overflow': ['month-end','feb-end'],
  'cron-month-end': ['month-end','feb-end'],
  'week-year': ['new-year'],
  'leap-day': ['leap-day','feb-end'],
  'cron-dst': ['clock-forward','clock-back'],
  'fixed-day': ['clock-forward','clock-back'],
  'clock-at-start': ['new-year'],
  'timer-overflow': ['timer'],
  expiry: ['expiry'],
};

// Route ownership, TTL units and business rules cannot be inferred from a
// matching source line. Require the caller to supply these inputs.
export function discover(found, { probe, seed = 0, ttl_minutes }) {
  if (typeof probe !== 'string' || probe.length > 200 || !/^\/(?!\/)[a-zA-Z0-9._~/-]*$/.test(probe) ||
      probe.split('/').some(s => s === '.' || s === '..')) throw new Error('Use a local probe path without a query');
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) throw new Error('seed must be an unsigned 32-bit integer');
  if (ttl_minutes !== undefined && (!Number.isInteger(ttl_minutes) || ttl_minutes < 2 || ttl_minutes > 525600))
    throw new Error('ttl_minutes must be 2 to 525600');
  const groups = new Map();
  for (const hit of found) {
    for (const edge of targets[hit.id] ?? []) {
      if (!groups.has(edge)) groups.set(edge, []);
      const sources = groups.get(edge);
      if (sources.length < 5) sources.push({ rule:hit.id, where:hit.where, review:hit.promise });
    }
  }
  const scenarios = [], skipped = [];
  const zones = ['Europe/Amsterdam','Australia/Lord_Howe'];
  const calendar = plan({ year:2028, zones });
  // Each pair starts at the same instant in UTC and in the zone of interest.
  // Choose a reproducible distance on either side of the boundary.
  let state = seed;
  const draw = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return 2 + state % 44;
  };
  const get = { path:probe };
  function add(edge, sources, start, zones, minutes) {
    const steps = [get, ...minutes.flatMap(m => [{ by:m + 'm' }, get])];
    const journey = { start, zones, steps };
    const {requests} = planJourney(journey);
    scenarios.push({ edge, sources, requests, journey });
  }
  for (const [edge,sources] of groups) {
    if (edge === 'expiry' || edge === 'timer') {
      if (edge === 'expiry' && ttl_minutes === undefined) {
        skipped.push({ edge, sources, reason:'Supply ttl_minutes from the contract' });
        continue;
      }
      // A timer above Node's delay limit may fire almost immediately.
      const jumps = edge === 'expiry' ? [ttl_minutes - 1, 2] : [1, 1];
      add(edge, sources, '2028-01-01T12:00Z', ['UTC'], jumps);
      continue;
    }
    for (const row of calendar.runs.filter(r => r.edge === edge)) {
      const before = draw(), after = draw();
      const start = new Date(Date.parse(row.boundary) - before * 60000).toISOString();
      add(edge, sources, start, [row.tz, 'UTC'], [before, after]);
    }
  }
  return { schema:'day365.discovery.v1', seed, scenarios, skipped,
    review:'GET status probes only. Confirm route relevance and add expected fields before running. The seed controls sampling distances only.' };
}
