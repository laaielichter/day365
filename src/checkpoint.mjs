import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { unpackJourney } from './compare.mjs';

const schema = 'day365.checkpoint.v1';
const limit = 1024 * 1024;
const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');

// A checkpoint contains completed zone results, never a process or cookie jar.
// Its checksum detects accidental edits. Only resume trusted local reports.
export function checkpoint(report, zones) {
  const data = { ...report, schema, ok:false, code:'CHECKPOINT', pendingZones:zones.slice(report.results.length) };
  const out = { ...data, checksum:digest(data) };
  if (Buffer.byteLength(JSON.stringify(out, null, 2)) + 1 > limit) throw new Error('CHECKPOINT_TOO_LARGE');
  return out;
}

export function restore(file, fingerprint, spec) {
  let saved;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > limit) throw new Error();
    saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch { throw new Error('CHECKPOINT_UNREADABLE'); }
  if (saved?.schema !== schema || saved.ok !== false || saved.code !== 'CHECKPOINT')
    throw new Error('CHECKPOINT_INVALID');
  const { checksum, ...data } = saved;
  if (digest(data) !== checksum) throw new Error('CHECKPOINT_CORRUPT');
  if (saved.fingerprint !== fingerprint || saved.steps !== spec.steps.length)
    throw new Error('CHECKPOINT_MISMATCH');
  const { results, pendingZones, retryZones } = saved;
  if (!Array.isArray(results) || !Array.isArray(retryZones) || results.length >= spec.zones.length ||
      !isDeepStrictEqual(results.map(r => r?.tz), spec.zones.slice(0, results.length)) ||
      !isDeepStrictEqual(pendingZones, spec.zones.slice(results.length)))
    throw new Error('CHECKPOINT_INVALID');
  unpackJourney({ ...saved, ok:retryZones.length === 0 });
  return results;
}
