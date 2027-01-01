const order = [];
let backwards = 0;
setTimeout(() => {
  // Both timers have the same deadline while the clock is frozen.
  setTimeout(() => {
    order.push('first');
    let previous = process.hrtime.bigint();
    for (let i = 0; i < 50000; i++) {
      const current = process.hrtime.bigint();
      if (current < previous) backwards++;
      previous = current;
    }
    process.nextTick(() => order.push('tick'));
    Promise.resolve().then(() => Promise.resolve().then(() => {
      clearTimeout(other);
      order.push('promise');
    }));
  }, 60000);
  const other = setTimeout(() => order.push('cancelled'), 60000);
}, 60000);
module.exports = () => ({ order, backwards });
if (require.main === module) require('node:http').createServer((req, res) => res.end(JSON.stringify({ order, backwards }))).listen(process.env.PORT);
