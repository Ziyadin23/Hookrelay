/**
 * JSON text of `value` with every object's keys sorted, so two payloads can be
 * compared without caring about key order (jsonb stores keys in its own order).
 *
 * Own keys only, and a key named `__proto__` is an ordinary key here
 * (Object.fromEntries defines it instead of assigning it, which would set a
 * prototype). It is deliberately not the production fingerprint code: a test
 * must not use the code it checks to compute what it expects.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeysDeep(value));
}

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [
          key,
          sortKeysDeep((value as Record<string, unknown>)[key]),
        ]),
    );
  }
  return value;
}
