// Reads the source and lists what depends on time, so that an agent knows what to test and what to promise.
import { discover } from './discovery.mjs';
import fs from 'node:fs';
import path from 'node:path';

const SKIP = /^(node_modules|venv|env|site-packages|__pycache__|dist|build|out|coverage|vendor|public|static|\..*|tests?|__tests__|e2e|docs|examples?)$/;
const CODE = /\.([cm]?[jt]sx?|py|sql|prisma)$/, NOT = /\.(min|test|spec|d)\.[cm]?[jt]sx?$|(^|[\\/])test_[^\\/]*\.py$|_test\.py$/;
const number = (s, names = new Map()) => s.replace(/\s/g, '').split('*').reduce((a, x) => a * (names.get(x) ?? (/^[\d_.]+(e\+?\d+)?$/i.test(x) ? Number(x.replaceAll('_', '')) : NaN)), 1); // 30 * DAY, 24 * 60 * 60_000
/** Constants such as DAY = 864e5. */
const constants = (text) => { const names = new Map(); for (const m of text.matchAll(/(?:\bconst|,)\s+([\w$]+)\s*=\s*([\w$][\w\s*.+$]*?)\s*(?=[,;\n])/g)) { const n = number(m[2], names); if (!Number.isNaN(n)) names.set(m[1], n); } return names; };
const JS = /\.[cm]?[jt]sx?$/, PY = /\.py$/;

// level: bug = wrong on some date, for certain. risk = often wrong. ask = the app keeps a promise about time here.
const RULES = [
  { id: 'timer-overflow', level: 'bug', in: JS, re: /\b(?:setTimeout|setInterval)\s*\(.*,\s*([\w$][\w\s*.+$]*)\)|^\s*\}\s*,\s*([\w$][\w\s*.+$]*)\)\s*;?/, when: (m, names) => number(m[1] ?? m[2], names) > 2147483647, why: 'Node timers cannot count past 24.8 days. This one fires after 1 millisecond.', ask: 'it still happens after the full period, also when the app restarted in between' },
  { id: 'long-timer', level: 'risk', in: JS, re: /\b(?:setTimeout|setInterval)\s*\(.*,\s*([\w$][\w\s*.+$]*)\)|^\s*\}\s*,\s*([\w$][\w\s*.+$]*)\)\s*;?/, when: (m, names) => { const n = number(m[1] ?? m[2], names); return n >= 36e5 && n <= 2147483647; }, why: 'A restart loses this timer, and its hour drifts when the clocks change.', ask: 'it happens once per period' },
  { id: 'month-overflow', level: 'bug', in: JS, re: /\.set(?:UTC)?Month\(.*get(?:UTC)?Month\(\)\s*[+-]/, why: 'One month after 31 January becomes 3 March, so February is skipped.', ask: 'a customer who joined on the 31st is handled exactly once in every calendar month' },
  { id: 'month-overflow', level: 'bug', in: PY, re: /\.replace\([^)]*\bmonth\s*=\s*[^)]*[+%-]/, why: 'This raises ValueError when the next month has no such day.', ask: 'a customer who joined on the 31st is handled exactly once in every calendar month' },
  { id: 'leap-day', level: 'bug', in: PY, re: /\.replace\([^)]*\byear\s*=\s*[^)]*[+-]/, why: 'This raises ValueError on 29 February.', ask: 'something from 29 February works the year after' },
  { id: 'leap-day', level: 'risk', in: JS, re: /\.set(?:UTC)?FullYear\(.*get(?:UTC)?FullYear\(\)\s*[+-]/, why: 'A year after 29 February becomes 1 March.', ask: 'something from 29 February ends on the day you want' },
  { id: 'week-year', level: 'bug', in: PY, re: /strf?time\([^)]*%G(?!.*%V)|strf?time\([^)]*%Y[^)]*%V/, why: 'The year and the ISO week do not belong together, so the last days of December get the wrong year.', ask: 'the weeks around New Year are right' },
  { id: 'week-year', level: 'bug', in: JS, re: /\bformat\(\s*[^)]*['"`][^'"`]*YYYY-MM-dd/, why: 'In date-fns YYYY is the year of the week, which is wrong around New Year. Use yyyy.', ask: 'dates around New Year are right' },
  { id: 'cron-dst', level: 'risk', re: /['"`](?:[\d*,/-]+\s+)?[\d*,/-]+\s+([1-3])\s+[\d*?,/LW-]+\s+[\w*,/-]+\s+[\w*?,/#L-]+['"`]/, why: 'When the clocks change, this hour is skipped or comes twice.', ask: 'the job runs once every night, also when the clocks change' },
  { id: 'cron-dst', level: 'risk', re: /getHours\(\)\s*={2,3}\s*[1-3]\b|\.hour\s*==\s*[1-3]\b|\bhour\s*=\s*['"]?[1-3]\b/, why: 'When the clocks change, this hour is skipped or comes twice.', ask: 'the job runs once every night, also when the clocks change' },
  { id: 'cron-month-end', level: 'risk', re: /['"`](?:[\d*,/-]+\s+)?[\d*,/-]+\s+[\d*,/-]+\s+(29|30|31)\s+\*\s+[\w*?]+['"`]/, why: 'Not every month has this day, so the job skips some months.', ask: 'the job runs once in every calendar month' },
  { id: 'clock-at-start', level: 'risk', in: JS, re: /^(?:export\s+)?(?:const|let|var)\s+\w+\s*=\s*(?:new Date\(\)|Date\.now\(\)|dayjs\(\)|moment\(\))/, why: 'The date is read once, when the app starts, and then stays the same for as long as it runs.', ask: 'what uses this date is right again the next day' },
  { id: 'clock-at-start', level: 'risk', in: PY, re: /^\w+\s*=\s*(?:datetime\.)*(?:datetime|date)\.(?:now|utcnow|today)\(/, why: 'The date is read once, when the app starts, and then stays the same for as long as it runs.', ask: 'what uses this date is right again the next day' },
  { id: 'clock-at-start', level: 'bug', in: PY, re: /^\s*(?:async\s+)?def\s.*=\s*(?:datetime\.)*(?:datetime|date|time)\.(?:now|utcnow|today|time)\(\)/, why: 'Python reads a default value once, when the function is defined. Every later call gets that same old date.', ask: 'a call on day 2 uses the date of day 2' },
  { id: 'fixed-day', level: 'risk', re: /(?:get(?:Time)?\(\)|Date\.now\(\)|now)\s*\+\s*(?:864e5|86_?400_?000|24\s*\*\s*60\s*\*\s*60\s*\*\s*1000)\b/, why: 'A day is not always 24 hours. On two days a year this is an hour off and can land on the wrong date.', ask: 'every calendar day is handled once' },
  { id: 'fixed-date', level: 'risk', re: /(?:new Date|Date\.parse|Date\.UTC|datetime|date|fromisoformat)\(\s*['"]?(20[2-9]\d)(?:-\d\d|\s*,)/, when: (m) => +m[1] >= new Date().getFullYear(), why: 'A fixed date in the code will pass one day.', ask: 'the app still works after this date' },
  { id: 'expiry', level: 'ask', re: /\b(?:expires(?:_?(?:in|at|on))?|expiry|expiration|max_?age|ttl|valid_?(?:until|for|days)|trial_?(?:days|ends?\w*)|renew\w*|retention\w*|remind\w*|streak\w*)\b\s*['"]?\s*[:=(]/i, why: 'Something ends or returns here.', ask: 'it works until this moment, stops right after it, and the user has a way on' },
  { id: 'schedule', level: 'ask', re: /\bcron\.schedule\(|\bnew Cron\(|\bscheduleJob\(|\badd_job\(|\bscheduled_job\(|\bcrontab\(|\bschedule\.every\(|@(?:daily|hourly|weekly|monthly)\b/, why: 'A job runs here.', ask: 'it runs the right number of times per day, week or month' },
  { id: 'database-clock', level: 'ask', re: /CURRENT_TIMESTAMP|(?<![.\w])NOW\(\)|@default\(now\(\)\)|\bfunc\.(?:now|current_timestamp)\(/, why: 'The database gives the time here.', ask: 'run with --postgres or --mysql, so that it gives the simulated time' },
];
const ORDER = { bug: 0, risk: 1, ask: 2 };

export function scan(dir, { limit = 60, probe, seed, ttl_minutes } = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new Error('limit must be 1 to 500');
  if (probe === undefined && (seed !== undefined || ttl_minutes !== undefined)) throw new Error('Give a probe path');
  const root = path.resolve(dir), found = []; let files = 0, cut = false;
  if (!fs.statSync(root, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`${dir} is not a folder`);
  const walk = (d, depth) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { if (depth < 12 && !SKIP.test(e.name) && !fs.existsSync(path.join(p, 'pyvenv.cfg'))) walk(p, depth + 1); continue; }
      if (!e.isFile() || !CODE.test(e.name) || NOT.test(p)) continue;
      if (files >= 20000) { cut = true; return; }
      let text; try { if (fs.statSync(p).size > 1e6) continue; text = fs.readFileSync(p, 'utf8'); } catch { continue; }
      files++; const names = JS.test(e.name) ? constants(text) : undefined;
      text.split(/\r?\n/).forEach((line, i) => {
        if (line.length > 500 || /^\s*(\/\/|#|\*|\/\*|--)/.test(line)) return;
        const hit = RULES.filter((r) => (!r.in || r.in.test(e.name)) && (() => { const m = r.re.exec(line); return m && (!r.when || r.when(m, names)); })()).sort((a, b) => ORDER[a.level] - ORDER[b.level])[0];
        if (hit) found.push({ level: hit.level, id: hit.id, where: `${path.relative(root, p).split(path.sep).join('/')}:${i + 1}`, code: line.trim().slice(0, 160), why: hit.why, promise: hit.ask });
      });
    }
  };
  walk(root, 0);
  found.sort((a, b) => ORDER[a.level] - ORDER[b.level]);
  const count = { bug: 0, risk: 0, ask: 0 }; for (const f of found) count[f.level]++;
  return { files, count, ...(probe === undefined ? {} : { discovery:discover(found.slice(0, limit), {probe,seed,ttl_minutes}) }), found: found.slice(0, limit), ...(found.length > limit ? { more: found.length - limit } : {}), ...(cut ? { note: 'Stopped after 20000 files. Scan a smaller folder.' } : {}), start: guess(root),
    next: found.length ? 'Read each place. Fix every `bug`. Prove a `risk` by opening the app and travelling to that date. Turn every `promise` that matters into a line in day365.scenario.mjs, then run the year.' : 'Nothing in the source depends on time in a way this scan knows. Libraries still can: run the year.' };
}

/** How this app is probably started with Day365. */
function guess(root) {
  const read = (f) => { try { return fs.readFileSync(path.join(root, f), 'utf8'); } catch { return ''; } };
  let pkg = {}; try { pkg = JSON.parse(read('package.json')); } catch {}
  const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).join('\n') + '\n' + read('requirements.txt') + read('pyproject.toml') + read('Pipfile') + read('prisma/schema.prisma');
  const flags = [/\b(pg|postgres(?:ql)?|psycopg\w*|asyncpg)\b/i.test(deps) && '--postgres', /\b(mysql2?|mariadb|pymysql|mysqlclient|aiomysql)\b/i.test(deps) && '--mysql'].filter(Boolean);
  const main = ['app/main.py', 'main.py', 'app.py', 'src/main.py'].find((f) => read(f)), mod = main?.replace(/\.py$/, '').replaceAll('/', '.');
  const start = pkg.scripts?.start ? (/^node\s/.test(pkg.scripts.start) ? pkg.scripts.start : 'npm start') : pkg.main && read(pkg.main) ? `node ${pkg.main}` : read('manage.py') ? 'python manage.py runserver --noreload $PORT' : main ? (/FastAPI\(|Starlette\(/.test(read(main)) ? `uvicorn ${mod}:app --port 8000` : `python ${main}`) : null;
  return start && `npx day365 ${[...flags, /--port 8000/.test(start) && '--port 8000', /\$PORT/.test(start) && ''].filter(Boolean).concat('').join(' ')}-- ${/\$PORT/.test(start) ? `sh -c "${start}"` : start}`;
}
