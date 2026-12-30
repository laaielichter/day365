export const validPointer = p => typeof p === 'string' && p.startsWith('/') && !/~(?![01])/.test(p);

export function read(value, pointer) {
  for (const part of pointer.slice(1).split('/')) {
    const key = part.replaceAll('~1', '/').replaceAll('~0', '~');
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) return undefined;
    value = value[key];
  }
  return value;
}
