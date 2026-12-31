// Reconstruct which checks could actually run from the recorded requests.
// Use elapsed hours, since local clock hours can repeat or disappear.
const phases = ['before','boundary','after'];
const hour = 3600000;
const instant = text => typeof text === 'string' && /(?:Z|[+-]\d{2}:\d{2})$/.test(text) ? Date.parse(text) : NaN;
const distinct = (list,max) => Array.isArray(list) && list.length <= max &&
  list.every(v=>typeof v === 'string' && v.length) && new Set(list).size === list.length;

export function matrixCoverage(report) {
  const {paths,fields} = report.checks;
  if (!distinct(paths,8) || !paths.length || !distinct(fields,12) || report.results.length > 48)
    throw new Error('Invalid matrix checks');
  const expected = report.results.length * paths.length * 3;
  const summary = {expected, observed:0, expectedComparisons:expected / 3 * 2 * fields.length,
    comparisons:0, stoppedEarly:0, gapCount:0, gaps:[], maskedCount:0, masked:[]};
  const verified = new Set(), cases = new Set();
  const key = (tz,edge,sample,field) => JSON.stringify([tz,edge,sample,field]);
  for (const [row,r] of report.results.entries()) {
    const start = instant(r.boundary) - hour;
    const id = JSON.stringify([r.tz,r.edge]);
    if (cases.has(id) || !Number.isFinite(start) || r.samples.length > 24)
      throw new Error('Invalid matrix case');
    cases.add(id);
    const slots = new Map();
    function gap(code,slot) {
      summary.gapCount++;
      if (summary.gaps.length < 16) summary.gaps.push({row,code,...(slot === undefined ? {} :
        {probe:slot % paths.length,phase:phases[Math.floor(slot / paths.length)]})});
    }
    let previous = -1;
    for (const s of r.samples) {
      const probe = paths.indexOf(s?.path);
      const phase = Math.floor((instant(s?.now)-start)/hour);
      if (probe < 0 || !phases[phase] || !Number.isInteger(s.status) ||
          (s.status !== 0 && (s.status < 100 || s.status > 599))) {
        gap('INVALID');
        continue;
      }
      const slot = phase * paths.length + probe;
      if (slots.has(slot)) { gap('DUPLICATE',slot); continue; }
      if (slot < previous) gap('ORDER',slot);
      previous = slot;
      slots.set(slot,s);
      summary.observed++;
    }
    const stopped = r.failures.some(f=>f.error === 'App stopped');
    const available = new Set();
    for (let slot = 0; slot < paths.length * 3; slot++) {
      const sample = slots.get(slot);
      if (!sample) {
        if (stopped && slot > previous) summary.stoppedEarly++;
        else gap('MISSING',slot);
        continue;
      }
      const probe = slot % paths.length;
      const phase = phases[Math.floor(slot / paths.length)];
      const success = sample.status >= 200 && sample.status < 300;
      const failures = r.failures.filter(f=>f.now === sample.now && f.path === sample.path);
      if (!success && !failures.some(f=>f.status === sample.status)) gap('MISSING_FAILURE',slot);
      for (const [field,pointer] of fields.entries()) {
        const present = success && !failures.some(f=>f.field === pointer && f.error === 'Missing JSON field');
        const baseline = probe * fields.length + field;
        if (phase === 'before' && present) available.add(baseline);
        if (present && available.has(baseline)) {
          verified.add(key(r.tz,r.edge,slot,pointer));
          if (phase !== 'before') summary.comparisons++;
        } else {
          summary.maskedCount++;
          if (summary.masked.length < 16) summary.masked.push({row,probe,phase,field,
            code:!success ? 'HTTP' : !present ? 'FIELD' : 'BASELINE'});
        }
      }
    }
  }
  return {summary, covers: item => !item.field || verified.has(key(item.tz,item.edge,item.sample,item.field))};
}
