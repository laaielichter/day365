// Run from the checkout with a second, unmodified checkout as the argument.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Toolbox } from '../src/tools.mjs';
import { compare } from '../src/compare.mjs';

if (!process.argv[2]) throw new Error('Supply the path of a reference checkout');
const reference = await import(pathToFileURL(resolve(process.argv[2],'src/compare.mjs')));
const cwd = mkdtempSync(join(tmpdir(),'d365-coverage-'));
const tools = new Toolbox();
try {
  writeFileSync(join(cwd,'app.cjs'), `
    let reads = 0;
    require('node:http').createServer((req,res)=>{
      if (req.url !== '/account') return res.end('ready');
      reads++;
      const mode = process.argv[2];
      if (mode === 'mask' && reads === 1) res.statusCode = 503;
      res.end(JSON.stringify({id:mode === 'broken' && reads === 2 ? null : 1}));
    }).listen(process.env.PORT,'127.0.0.1');
  `);
  const reports = [];
  for (const [zone,edge] of [['UTC','leap-day'],['Europe/Amsterdam','clock-forward'],['Australia/Lord_Howe','clock-back']]) {
    const run = mode => tools.call('run_matrix',{cwd,command:[process.execPath,'app.cjs',mode],
      year:2028,zones:[zone],cases:[edge],probes:['/account'],stable:['/id'],wait_seconds:120});
    const broken = await run('broken'), fixed = await run('fixed'), masked = await run('mask');
    assert.equal(broken.results[0].failures[0].field,'/id');
    assert.equal(fixed.ok,true);
    assert.equal(masked.results[0].failures[0].status,503);
    const partial = structuredClone(fixed);
    partial.results[0].samples.splice(1,1);
    reports.push({broken,fixed,masked,partial});
  }
  for (const [name,diff] of [['reference',reference.compare],['candidate',compare]]) {
    let confirmed = 0, falseRemovals = 0, falseAlarms = 0;
    for (const {broken,fixed,masked,partial} of reports) {
      confirmed += diff(broken,fixed).gone.length;
      falseAlarms += Number(!diff(fixed,fixed).ok);
      for (const r of [masked,partial]) falseRemovals += diff(broken,r).gone.length;
    }
    const rounds = [];
    for (let round=0; round<6; round++) {
      const start = performance.now();
      for (let i=0; i<100; i++) for (const {broken,fixed,masked,partial} of reports) {
        diff(broken,fixed);
        diff(broken,masked);
        diff(broken,partial);
      }
      if (round) rounds.push(Math.round((performance.now()-start)*100)/100);
    }
    console.log(JSON.stringify({name,confirmed,falseRemovals,falseAlarms,comparisonsPerRound:900,rounds,node:process.version}));
    if (name === 'candidate') assert.deepEqual([confirmed,falseRemovals,falseAlarms],[3,0,0]);
  }
} finally {
  await tools.close();
  rmSync(cwd,{recursive:true,force:true});
}
