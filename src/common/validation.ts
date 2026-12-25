import {
  isISO8601,
  ValidateBy,
  ValidateIf,
  ValidationArguments,
  ValidationOptions,
} from 'class-validator';
import { describeUnstorableText, findJsonProblem } from './storable.js';

/**
 * For PATCH bodies: the field may be omitted, but if present it is validated,
 * so `null` is rejected. (class-validator's @IsOptional() lets null through,
 * which would reach the database as "set this column to NULL".)
 */
export function OptionalNotNull(): PropertyDecorator {
  return ValidateIf((_object, value) => value !== undefined);
}

/**
 * For a free-form JSON object that goes into a `jsonb` column: refuses what
 * cannot be stored as it was sent (a NUL or an unpaired surrogate in any
 * string or key, a `__proto__` key, a number out of range) and a document
 * nested more than MAX_JSON_DEPTH levels deep, and names the place. See
 * `findJsonProblem`. A value that is not an object or an array is
 * left to the type decorator next to it (@IsObject()), so it is reported once.
 */
export function IsStorableJson(options?: ValidationOptions): PropertyDecorator {
  const problemWith = (value: unknown, property: string) =>
    typeof value === 'object' && value !== null
      ? findJsonProblem(value, property)
      : undefined;
  return ValidateBy(
    {
      name: 'isStorableJson',
      validator: {
        validate: (value: unknown, args?: ValidationArguments) =>
          problemWith(value, args?.property ?? 'value') === undefined,
        defaultMessage: (args?: ValidationArguments) =>
          problemWith(args?.value, args?.property ?? 'value') ?? '',
      },
    },
    options,
  );
}

/**
 * For a string that goes into a Postgres `text` column and is not already
 * pinned down by a pattern: refuses a NUL, which the database rejects (the
 * request would answer 500), and an unpaired surrogate, which it would turn
 * into U+FFFD without a word. Anything else is left to the other decorators,
 * so it is reported once. See `describeUnstorableText`.
 */
export function IsStorableText(options?: ValidationOptions): PropertyDecorator {
  const problemWith = (value: unknown) =>
    typeof value === 'string' ? describeUnstorableText(value) : undefined;
  return ValidateBy(
    {
      name: 'isStorableText',
      validator: {
        validate: (value: unknown) => problemWith(value) === undefined,
        defaultMessage: (args?: ValidationArguments) =>
          `${args?.property ?? 'value'} contains ${problemWith(args?.value)}, which cannot be stored`,
      },
    },
    options,
  );
}

/** `2026-12-24T10:00:00Z`, or with an offset like `+05:00`; seconds are optional. */
const ZONED_DATE_TIME =
  /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)$/;

/**
 * For a point in time sent as a string. The zone is required: without one,
 * `2026-12-24T10:00` would silently mean the server's local time.
 */
export function IsZonedDateTime(
  options?: ValidationOptions,
): PropertyDecorator {
  return ValidateBy(
    {
      name: 'isZonedDateTime',
      validator: {
        validate: (value: unknown) =>
          typeof value === 'string' &&
          ZONED_DATE_TIME.test(value) &&
          // The pattern checks the shape, this the calendar (no 30 February).
          isISO8601(value, { strict: true }),
        defaultMessage: (args?: ValidationArguments) =>
          `${args?.property ?? 'value'} must be an ISO 8601 date and time with a zone, such as 2026-12-24T10:00:00Z or 2026-12-24T15:00:00+05:00`,
      },
    },
    options,
  );
}

/** Event types like `order.paid`, `user.created`, `invoice_v2.failed`. */
export const EVENT_TYPE_PATTERN = /^[a-zA-Z0-9_.-]{1,100}$/;
/** The same rule in words, for the message: people read it, not the pattern. */
export const EVENT_TYPE_RULE =
  'must be 1 to 100 letters (a-z, A-Z), digits, dots, underscores or hyphens';
