// Alternate call order to avoid giving the warm process to one implementation.
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { analyse } from '../src/detect.mjs';
const { analyse: reference } = await import(pathToFileURL(path.resolve(process.argv[2], 'src/detect.mjs')));
const start = Date.parse('2028-01-01T10:00Z'), days = 365, events = [];
for (const [id,tz] of ['UTC','Europe/Amsterdam','Australia/Lord_Howe','America/New_York'].entries()) {
  events.push({ type:'job', id, tz, expr:'0 10 * * *', lib:'test' });
  for (let d=0; d<days; d++) if (d !== 60) events.push({ type:'run', id, at:start+d*86400000 });
}
const sample = { start, days, events, probes:[], stats:[], files:[], promises:[], logs:[] };
const expected = reference(sample,null);
assert.equal(expected.length,4);
for (let round=0; round<5; round++) {
  for (const fn of round%2 ? [analyse, reference] : [reference, analyse]) {
    const t = performance.now();
    const found = fn(sample,null);
    const ms = performance.now()-t;
    assert.deepEqual(found, expected);
    console.log(fn === reference ? 'before' : 'after', ms.toFixed(2));
  }
}
