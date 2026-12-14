import { NotFoundException, PipeTransform } from '@nestjs/common';

/**
 * What an ID in a path may look like: 1 to 64 letters, digits, `_` and `-`.
 *
 * This is not the exact format of the IDs Prisma makes for `@default(cuid())`
 * (`c` and 24 lowercase letters or digits). The column is plain text, and a
 * stricter rule would answer 404 for every row that did not come from that
 * generator, with nothing in the log to say why: rows added by hand or
 * imported, the readable IDs a test gives its rows, a UUID on the day the
 * schema moves to them. cuid, cuid2, UUID, nanoid and ULID all fit; what is
 * refused is what cannot be in an ID of ours.
 */
const RESOURCE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * For an `:id` in the path. An ID that can't be one of ours answers 404, the
 * same as an ID that doesn't exist (and as another application's resource: see
 * the architecture rules), without asking the database. Asking it would be
 * worse than useless: an ID with a NUL in it (`%00`) makes Postgres fail, and
 * that answered 500.
 *
 * 404 and not 400: from the outside there is no resource at that address, and
 * the answer must not tell "malformed" from "not yours" or "gone". Guards run
 * before pipes, so a request without credentials is still answered 401.
 *
 * `resource` is the name used in the message, the one the services use for an
 * unknown ID: "Event not found".
 */
export class ResourceIdPipe implements PipeTransform<unknown, string> {
  constructor(private readonly resource: string) {}

  transform(value: unknown): string {
    if (typeof value !== 'string' || !RESOURCE_ID_PATTERN.test(value)) {
      throw new NotFoundException(`${this.resource} not found`);
    }
    return value;
  }
}
