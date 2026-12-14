import {
  BadRequestException,
  createParamDecorator,
  ExecutionContext,
  PipeTransform,
} from '@nestjs/common';
import { validate } from 'class-validator';
import type { Request } from 'express';
import { CreateEventDto } from './dto/event.dto.js';

const FIELDS = ['eventType', 'payload'];

/**
 * Validates the body of POST /v1/events and returns it as a CreateEventDto
 * whose `payload` is the very object JSON.parse produced.
 *
 * The global ValidationPipe cannot be used for this body. It treats the body as
 * a graph of DTOs: Nest deletes the keys `__proto__`, `constructor` and
 * `prototype` at any depth (in place), and class-transformer's deep copy drops
 * every key that is also a method of Object.prototype (`toString`, `valueOf`,
 * ...). The payload is not a DTO, it is the customer's data, and we store, sign
 * and deliver it as sent. (A property-level @Transform that returns the
 * original `payload` is not enough: by then Nest has already stripped the
 * original, and the copy made before it overflows the stack on deep input.)
 *
 * So the body is read untouched (see `EventBody`), the DTO is built by hand
 * with the same `payload` object, and class-validator only validates it. It
 * does not look inside `payload`.
 */
export class EventBodyPipe implements PipeTransform<
  unknown,
  Promise<CreateEventDto>
> {
  async transform(body: unknown): Promise<CreateEventDto> {
    // Anything but a JSON object (an array, no body at all) is reported like an
    // object without the fields.
    const fields: Record<string, unknown> = isJsonObject(body) ? body : {};

    // Only the two known fields are copied, by name: an unknown key such as
    // `__proto__` is reported below and never assigned.
    const dto = new CreateEventDto();
    dto.eventType = fields.eventType as string;
    dto.payload = fields.payload as Record<string, unknown>;

    const messages = [
      // The same wording as the global pipe's `forbidNonWhitelisted`.
      ...Object.keys(fields)
        .filter((key) => !FIELDS.includes(key))
        .map((key) => `property ${key} should not exist`),
      ...(await validate(dto)).flatMap((error) =>
        Object.values(error.constraints ?? {}),
      ),
    ];
    if (messages.length > 0) throw new BadRequestException(messages);
    return dto;
  }
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The request body as the body parser produced it. No pipe has touched it. */
const RawBody = createParamDecorator(
  (_data: unknown, context: ExecutionContext): unknown =>
    context.switchToHttp().getRequest<Request>().body,
);

/**
 * `@Body()` for POST /v1/events. A custom parameter decorator, because the
 * global ValidationPipe skips those (`validateCustomDecorators` is off), and it
 * brings its own pipe. See EventBodyPipe for why.
 *
 * It is invisible to the OpenAPI generator, so the route also needs
 * `@ApiBody({ type: CreateEventDto })`.
 */
export const EventBody = (): ParameterDecorator => RawBody(new EventBodyPipe());
