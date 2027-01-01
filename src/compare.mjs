import fs from 'node:fs';
import { matrixCoverage } from './matrix-coverage.mjs';
import { isDeepStrictEqual } from 'node:util';

export function loadReport(file) {
  if (typeof file !== 'string' || !fs.statSync(file).isFile()) throw new Error('Expected a JSON report file');
  let data;
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { throw new Error('Expected a Day365 JSON report'); }
  unpack(data);
  return data;
}

function unpack(r) {
  if (!r || typeof r.ok !== 'boolean') throw new Error('Expected a Day365 report');
  if (Array.isArray(r.findings) && Number.isInteger(r.days) && typeof r.tz === 'string') {
    const issues = r.findings.map(({ kind, title, day, level, where }) => {
      if (typeof title !== 'string' || typeof kind !== 'string' || !Number.isInteger(day) || !['break','warn','info'].includes(level))
        throw new Error('Invalid finding');
      const name = kind === 'status' ? title.replace(/ \((and never recovers|\d+ of \d+ days)\)$/, '') : title;
      const site = ['job','timer-overflow','crash','log'].includes(kind) ? where : undefined;
      return { key: JSON.stringify([kind, name, site]), item: { kind, title, day, level, where } };
    });
    const coverage = { tz: r.tz, scope: r.scope, blocked: r.blockedHosts, clocks: r.databaseClockFiles };
    return { type: 'year', issues, coverage, known: !!r.scope, through: r.days };
  }
  if (Array.isArray(r.results) && r.results.length && r.results.length === r.total && Number.isInteger(r.year)) {
    const cases = [], issues = [];
    for (const row of r.results) {
      if (!row.tz || !row.edge || !Array.isArray(row.failures) || !Array.isArray(row.samples) || row.ok !== !row.failures.length)
        throw new Error('Invalid matrix result');
      cases.push([row.tz, row.edge, row.boundary, row.blockedHosts, row.databaseClockFiles]);
      for (const f of row.failures) {
        const sample = f.now ? row.samples.findIndex(s => s.now === f.now && s.path === f.path) : -1;
        const item = { tz: row.tz, edge: row.edge, path: f.path, field: f.field, error: f.error, status: f.status, sample };
        issues.push({ key: JSON.stringify(item), item });
      }
    }
    const coverage = { year: r.year, cases, checks: r.checks, skipped: r.skipped };
    return { type: 'matrix', issues, coverage, known: !!r.checks, matrix: r.checks && matrixCoverage(r) };
  }
  throw new Error('Expected a run_year or run_matrix JSON report');
}

export function compare(before, after) {
  const a = unpack(before), b = unpack(after);
  if (a.type !== b.type) throw new Error('Compare two years or two matrices');
  const reasons = [];
  const matrix = a.matrix && b.matrix && {before:a.matrix.summary,after:b.matrix.summary};
  if (matrix && (matrix.before.gapCount || matrix.after.gapCount || matrix.after.stoppedEarly))
    reasons.push('Incomplete or inconsistent matrix samples. Inspect matrixCoverage.');
  if (!a.known || !b.known) reasons.push('Missing coverage metadata. Generate both reports with Day365 0.7 or later.');
  if (!isDeepStrictEqual(a.coverage, b.coverage)) reasons.push('Test settings or simulated coverage differ.');
  if (b.through < a.through) reasons.push('The second run stopped earlier.');
  const groups = new Map(), added = [], earlier = [], later = [], escalated = [], gone = [], unverified = [];
  const rank = { info: 0, warn: 1, break: 2 };
  for (const { key, item } of a.issues) {
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  let matched = 0;
  for (const { key, item } of b.issues) {
    const previous = groups.get(key)?.pop();
    if (!previous) { added.push(item); continue; }
    matched++;
    if (item.day < previous.day) earlier.push({ ...item, wasDay: previous.day });
    if (item.day > previous.day) later.push({ ...item, wasDay: previous.day });
    if (rank[item.level] > rank[previous.level]) escalated.push({ ...item, wasLevel: previous.level });
  }
  for (const group of groups.values()) for (const item of group) {
    const unknown = reasons.length || (matrix && !b.matrix.covers(item));
    (unknown ? unverified : gone).push(item);
  }
  const comparable = reasons.length === 0;
  return { ...(matrix ? {matrixCoverage:matrix} : {}), ok: comparable && !unverified.length && !added.length && !earlier.length && !escalated.length, currentOk: after.ok,
    type: b.type, comparable, reasons, matched, added, earlier, later, escalated, gone, unverified };
}
