// Synthetic cache. The stale copy incorrectly loses the account ID after an hour.
let start;
require('node:http').createServer((req,res) => {
  if (req.url !== '/account') return res.end('ready');
  start ??= Date.now();
  const expired = Date.now() - start >= 3600000;
  const lost = expired && !process.argv.includes('--fixed');
  res.setHeader('content-type','application/json');
  res.end(JSON.stringify({id:lost ? null : 'synthetic', cached:!expired}));
}).listen(process.env.PORT,'127.0.0.1');
