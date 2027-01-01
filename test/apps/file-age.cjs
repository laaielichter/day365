const fs = require('node:fs');
let written;
setTimeout(() => {
  written = Date.now();
  fs.writeFileSync('first.txt','1');
  fs.copyFileSync('first.txt','copy.txt');
  fs.appendFileSync('log.txt','entry');
  const fd = fs.openSync('direct.txt','w');
  try { fs.writeSync(fd,'data'); } finally { fs.closeSync(fd); }
  fs.writeFileSync('changed.txt','data');
  fs.utimesSync('changed.txt',946684800,946684800);
}, 6 * 3600000);
require('node:http').createServer(async (req,res) => {
  if (!written) return res.end('ready');
  const first = fs.statSync('first.txt');
  res.end(JSON.stringify({written,mtime:first.mtimeMs,date:+first.mtime,
    copy:fs.statSync('copy.txt').mtimeMs, log:fs.lstatSync('log.txt').mtimeMs,
    direct:(await fs.promises.stat('direct.txt')).mtimeMs,
    changed:fs.statSync('changed.txt').mtimeMs}));
}).listen(process.env.PORT);
