// Run each engine in a fresh process. See benchmarks/README.md.
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const assert = require('node:assert/strict');
const engine = process.argv[2];
const real = process.hrtime.bigint.bind(process.hrtime);
const expected = { order: ['first', 'tick', 'promise'], backwards: 0 };
async function sample() {
  const started = real();
  let result;
  if (engine === 'day365') {
    const { Toolbox } = await import(pathToFileURL(path.resolve(process.argv[3] || '.', 'src/tools.mjs')));
    const box = new Toolbox();
    try {
      await box.call('open_app', { command: [process.execPath, 'precision.cjs'],
        cwd: path.resolve(__dirname, '../test/apps'), start: '2028-01-01', tz: 'UTC' });
      await box.call('travel', { by: '1d' });
      result = (await box.call('request', { path: '/' })).json;
    } finally { await box.close(); }
  } else {
    let advance, restore;
    if (engine === 'sinon') {
      const clock = require('@sinonjs/fake-timers').install({now: Date.UTC(2028,0,1)});
      advance = () => clock.tickAsync(86400000);
      restore = () => clock.uninstall();
    } else if (engine === 'jest') {
      const clock = new (require('@jest/fake-timers').ModernFakeTimers)({global, config:{fakeTimers:{}}});
      clock.useFakeTimers({now: Date.UTC(2028,0,1)});
      advance = () => clock.advanceTimersByTimeAsync(86400000);
      restore = () => clock.useRealTimers();
    } else throw Error('Use day365, sinon or jest');
    try {
      const read = require('../test/apps/precision.cjs');
      await advance();
      result = read();
    } finally { restore(); }
  }
  console.log(JSON.stringify({ engine, ms: Number(real()-started)/1e6, result }));
  assert.deepEqual(result, expected);
}
sample().catch(e => { console.error(e.message); process.exitCode = 1; });
