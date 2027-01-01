// Measure whole CLI workflows, including launch, readiness and teardown.
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const cwd = fileURLToPath(new URL('../demo/', import.meta.url));
for (let round=1; round<=3; round++) {
  for (const fixed of round % 2 ? [false,true] : [true,false]) {
    const start = performance.now();
    const run = spawnSync(process.execPath, [
      '../bin/day365.mjs','contrast','contrast.json','--',process.execPath,'contrast.cjs',
      ...(fixed ? ['--fixed'] : []),
    ], { cwd, encoding:'utf8', timeout:150000 });
    const ms = Math.round(performance.now()-start);
    assert.equal(run.status,fixed ? 0 : 1,run.stderr);
    const {code,evidence,changes} = JSON.parse(run.stdout);
    assert.equal(code,fixed ? 'DIFFERENCE' : 'REGRESSION');
    assert.deepEqual(changes[0].fields,fixed ? ['/cached'] : ['/cached','/id']);
    assert.deepEqual(evidence.map(e=>e.arm),['A','B','B','A']);
    assert.ok(evidence.every(e=>e.through===3));
    console.log(JSON.stringify({round,fixed,code,ms,node:process.version,platform:process.platform}));
  }
}
