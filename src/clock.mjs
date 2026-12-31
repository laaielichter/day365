// Points in time, the way a person or an agent would say them.
const UNIT = { s: 1e3, sec: 1e3, m: 6e4, min: 6e4, minute: 6e4, second: 1e3, h: 36e5, hour: 36e5, d: 864e5, day: 864e5, w: 6048e5, week: 6048e5 };
const formats = new Map();
const parts = (ms, tz) => {
  if (!formats.has(tz)) formats.set(tz, new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }));
  const p = Object.fromEntries(formats.get(tz).formatToParts(new Date(ms)).map((x) => [x.type, +x.value]));
  return [p.year, p.month - 1, p.day, p.hour, p.minute, p.second];
};
/** Minutes that local time is ahead of UTC. */
export const offset = (ms, tz) => (Date.UTC(...parts(ms, tz)) - Math.floor(ms / 1000) * 1000) / 6e4;
/** The moment that a clock on the wall in `tz` shows this. */
function fromLocal(wall, tz) {
  const guess = wall - offset(wall, tz) * 6e4;
  return wall - offset(guess, tz) * 6e4;
}
export function show(ms, tz, precise = false) {
  const o = offset(ms, tz), a = Math.abs(o), two = (n) => String(Math.trunc(n)).padStart(2, '0');
  return `${new Date(ms + o * 6e4).toISOString().slice(0, precise && ms % 1000 ? 23 : 19)}${o < 0 ? '-' : '+'}${two(a / 60)}:${two(a % 60)}`;
}
const months = (ms, n, tz) => { // 31 January plus a month is the last day of February
  const [y, m, d, ...t] = parts(ms, tz), last = new Date(Date.UTC(y, m + n + 1, 0)).getUTCDate();
  return fromLocal(Date.UTC(y, m + n, Math.min(d, last), ...t, new Date(ms).getUTCMilliseconds()), tz);
};
const midnight = (y, m, d, tz) => fromLocal(Date.UTC(y, m, d), tz);

/** Moments that break apps. Each one is just before it happens, so that a small next step goes through it. */
export const MOMENTS = {
  dst: (now, tz) => {
    const was = offset(now, tz); let a = now, b;
    for (b = now + 864e5; offset(b, tz) === was; b += 864e5) { a = b; if (b - now > 800 * 864e5) throw new Error(`${tz} has no daylight saving. Open the app in a zone that has it, such as Europe/Amsterdam.`); }
    while (b - a > 1000) { const c = Math.floor((a + b) / 2); if (offset(c, tz) === was) a = c; else b = c; }
    return Math.round(b / 6e4) * 6e4 - 36e5;
  },
  'month-end': (now, tz) => { const [y, m] = parts(now, tz), t = midnight(y, m + 1, 1, tz) - 36e5; return t > now ? t : midnight(y, m + 2, 1, tz) - 36e5; },
  'new-year': (now, tz) => { const [y] = parts(now, tz), t = midnight(y + 1, 0, 1, tz) - 36e5; return t > now ? t : midnight(y + 2, 0, 1, tz) - 36e5; },
  'leap-day': (now, tz) => { for (let [y] = parts(now, tz); ; y++) { const t = midnight(y, 1, 29, tz) - 36e5; if (new Date(Date.UTC(y, 1, 29)).getUTCMonth() === 1 && t > now) return t; } },
};

/** "31d", "6h", "2 weeks", "1 month", "1y" after `now`. Months and years follow the calendar. */
export function after(now, by, tz) {
  const m = /^\+?\s*(\d+(?:\.\d+)?)\s*([a-z]+)$/i.exec(String(by).trim()), n = m && +m[1], u = m && m[2].toLowerCase();
  if (m && /^(mo|months?|y|years?)$/.test(u) && Number.isInteger(n)) return months(now, u[0] === 'y' ? n * 12 : n, tz);
  const unit = m && (UNIT[u] ?? UNIT[u.replace(/s$/, '')]);
  if (!unit) throw new Error(`"${by}" is not a length of time. Use for example 90m, 6h, 31d, 2w, 1mo or 1y.`);
  return now + n * unit;
}

/** A date, a date with a time, or the name of a moment. Without a zone it is local time in `tz`. */
export function moment(to, now, tz) {
  const text = String(to).trim();
  if (Object.hasOwn(MOMENTS, text)) return MOMENTS[text](now, tz);
  const m = /^(\d{4}-\d\d-\d\d)(?:[T ](\d\d:\d\d(?::\d\d)?(?:\.\d+)?)(Z|[+-]\d\d:?\d\d)?)?$/i.exec(text);
  const t = m ? (m[3] ? Date.parse(text.replace(' ', 'T')) : fromLocal(Date.parse(`${m[1]}T${m[2] ?? '00:00'}Z`), tz)) : NaN;
  if (Number.isNaN(t)) throw new Error(`"${to}" is not a moment. Use a date such as 2027-03-28 or 2027-03-28T01:30, or one of: ${Object.keys(MOMENTS).join(', ')}.`);
  const wall = Date.parse(`${m[1]}T${m[2] ?? '00:00'}Z`);
  if (new Date(wall).toISOString().slice(0, 10) !== m[1] ||
      (!m[3] && t + offset(t, tz) * 60000 !== wall))
    throw new Error(`Time does not exist in ${tz}. Check the date or specify a UTC offset.`);
  return t;
}
