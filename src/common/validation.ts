import {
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

/** Event types like `order.paid`, `user.created`, `invoice_v2.failed`. */
export const EVENT_TYPE_PATTERN = /^[a-zA-Z0-9_.-]{1,100}$/;
