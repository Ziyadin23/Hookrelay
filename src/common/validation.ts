import { ValidateIf } from 'class-validator';

/**
 * For PATCH bodies: the field may be omitted, but if present it is validated,
 * so `null` is rejected. (class-validator's @IsOptional() lets null through,
 * which would reach the database as "set this column to NULL".)
 */
export function OptionalNotNull(): PropertyDecorator {
  return ValidateIf((_object, value) => value !== undefined);
}

/** Event types like `order.paid`, `user.created`, `invoice_v2.failed`. */
export const EVENT_TYPE_PATTERN = /^[a-zA-Z0-9_.-]{1,100}$/;
