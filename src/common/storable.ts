/**
 * What cannot be stored as it was sent, found before it reaches Postgres.
 * Without these checks the database refuses the value and the request answers
 * 500, or the value is silently changed on the way in. A producer that retries
 * on 5xx sends the same event forever.
 *
 *  - U+0000 (NUL) is refused by `text` (22021) and by `jsonb` strings and keys
 *    (22P05).
 *  - An unpaired surrogate (half of an emoji, say) is refused by `jsonb`
 *    (22P02). `text` takes it, but as U+FFFD: silently another character.
 *  - A key named `__proto__`. JSON.parse makes it a key like any other, but
 *    Prisma copies an object with `copy[key] = value`, which for that key sets
 *    the copy's prototype: the key would vanish from the stored event. It has
 *    no use in a webhook payload anyway, and it is the classic
 *    prototype-pollution key for a receiver that merges the data into an
 *    object.
 *  - A number that is out of range (`1e999`). JSON.parse reads it as
 *    Infinity, and JSON.stringify writes Infinity as `null`: the event would be
 *    stored, signed and delivered with another value than the one sent.
 *
 * We reject such input instead of cleaning it: what the producer sent is what
 * we store, sign and deliver, or it is not accepted at all.
 */

/** How many levels of objects and arrays a JSON document may have. */
export const MAX_JSON_DEPTH = 64;

/** Longest path or key quoted in a message, so an error stays small. */
const MAX_QUOTED_LENGTH = 100;

// With the `u` flag a valid surrogate pair is one code point, so what is left
// matching \p{Surrogate} is exactly the unpaired ones.
const UNPAIRED_SURROGATE = /\p{Surrogate}/u;

/**
 * Why `text` cannot be stored as it is ("a NUL character (U+0000)"), or
 * undefined if it can. Fits into "<where> contains <result>, which cannot be
 * stored".
 */
export function describeUnstorableText(text: string): string | undefined {
  if (text.includes('\u0000')) return 'a NUL character (U+0000)';
  const surrogate = UNPAIRED_SURROGATE.exec(text);
  if (surrogate) {
    const hex = surrogate[0].charCodeAt(0).toString(16).toUpperCase();
    return `an unpaired surrogate (U+${hex})`;
  }
  return undefined;
}

/** A value in the document, with the way back to the root for naming it. */
interface Visit {
  value: unknown;
  parent: Visit | null;
  /** Where it sits in its parent: the key or the array index. */
  key: string | number;
  /** 1 for the root. */
  depth: number;
}

/**
 * The first reason a JSON value (as JSON.parse returns it) cannot be stored,
 * as a sentence for the producer, or undefined if it is fine:
 *
 *  - nested more than MAX_JSON_DEPTH levels deep,
 *  - a string or an object key that `describeUnstorableText` refuses,
 *  - an object key named `__proto__`,
 *  - a number that is not finite (`1e999`).
 *
 * `name` is what the value is called in the message (`payload`).
 *
 * One walk checks them all, and it has to be safe on the worst input, a document
 * nested hundreds of thousands of levels deep (a 256 KB body is enough): so it
 * keeps its own stack instead of recursing, and it stops at the first
 * container that is too deep without looking below it.
 */
export function findJsonProblem(
  value: unknown,
  name: string,
): string | undefined {
  const pending: Visit[] = [{ value, parent: null, key: name, depth: 1 }];
  while (pending.length > 0) {
    const visit = pending.pop() as Visit;
    const current = visit.value;

    const leaf = leafProblem(current);
    if (leaf) return `${pathOf(visit, name)} ${leaf}`;
    if (typeof current !== 'object' || current === null) continue;

    if (visit.depth > MAX_JSON_DEPTH) {
      return `${name} must not be nested more than ${MAX_JSON_DEPTH} levels deep`;
    }

    const entries: [string | number, unknown][] = Array.isArray(current)
      ? current.map((child, index) => [index, child])
      : Object.entries(current);
    for (const [key] of entries) {
      if (key === '__proto__') {
        return `the key "__proto__" of ${pathOf(visit, name)} is not allowed`;
      }
      const found =
        typeof key === 'string' ? describeUnstorableText(key) : undefined;
      if (found) {
        const quoted = shorten(JSON.stringify(key));
        return `the key ${quoted} of ${pathOf(visit, name)} contains ${found}, which cannot be stored`;
      }
    }
    // Pushed backwards, so the first child is the next one visited.
    for (let index = entries.length - 1; index >= 0; index--) {
      const [key, child] = entries[index];
      if (needsLook(child)) {
        pending.push({
          value: child,
          parent: visit,
          key,
          depth: visit.depth + 1,
        });
      }
    }
  }
  return undefined;
}

/**
 * What is wrong with a string or a number, as the rest of a sentence that
 * starts with where it is ("<path> contains ..."), or undefined if nothing is.
 */
function leafProblem(leaf: unknown): string | undefined {
  if (typeof leaf === 'string') {
    const found = describeUnstorableText(leaf);
    return found && `contains ${found}, which cannot be stored`;
  }
  if (typeof leaf === 'number' && !Number.isFinite(leaf)) {
    return 'is a number too large to represent';
  }
  return undefined;
}

/**
 * Whether a value in a container has to be visited. Booleans, null and
 * ordinary numbers have nothing to check, and are left out.
 */
function needsLook(child: unknown): boolean {
  return (
    typeof child === 'string' ||
    (typeof child === 'object' && child !== null) ||
    (typeof child === 'number' && !Number.isFinite(child))
  );
}

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/** `payload.items[2]["first name"]`: how a visit is reached from the root. */
function pathOf(visit: Visit, name: string): string {
  const segments: string[] = [];
  for (let up: Visit = visit; up.parent !== null; up = up.parent) {
    segments.push(
      typeof up.key === 'number'
        ? `[${up.key}]`
        : IDENTIFIER.test(up.key)
          ? `.${up.key}`
          : `[${JSON.stringify(up.key)}]`,
    );
  }
  return shorten(name + segments.reverse().join(''));
}

/** `text`, or its start and its end with an ellipsis between if it is long. */
function shorten(text: string): string {
  if (text.length <= MAX_QUOTED_LENGTH) return text;
  const half = MAX_QUOTED_LENGTH / 2;
  return `${text.slice(0, half)}…${text.slice(-half)}`;
}
