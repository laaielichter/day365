// Disposable SQLite ledger. Start only in a Day365 copy with synthetic data.
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';

const file = join(mkdtempSync('ledger-'), 'test.sqlite');
const db = new DatabaseSync(file);
db.exec(`BEGIN;
  CREATE TABLE events (created INTEGER DEFAULT (unixepoch('now') * 1000));
  INSERT INTO events DEFAULT VALUES;
  ALTER TABLE events ADD COLUMN revision INTEGER DEFAULT 1;
  COMMIT;
  BEGIN;
  INSERT INTO events DEFAULT VALUES;
  ROLLBACK;`);
db.close();

http.createServer((req, res) => {
  if (req.url !== '/ledger') return res.end('ready');
  const connection = new DatabaseSync(file);
  try {
    connection.exec('BEGIN');
    const row = connection.prepare(`SELECT created, revision, count(*) AS rows,
      unixepoch('now') * 1000 AS observed FROM events`).get();
    connection.exec('COMMIT');
    res.end(JSON.stringify(row));
  } finally { connection.close(); }
}).listen(process.env.PORT);
