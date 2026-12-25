import { IsString } from 'class-validator';
import { IsZonedDateTime, OptionalNotNull } from '../../common/validation.js';

export class ReplayMissedDto {
  /** Replay events accepted at or after this time: ISO 8601 with a zone, such as `2026-12-24T10:00:00Z`. It may be from before the endpoint existed. */
  @IsZonedDateTime()
  since: string;

  /** The `nextCursor` of the previous call, passed back unchanged; leave it out of the first one. */
  // null is refused: a `nextCursor` of null means "finished", and a client that
  // passed it back would otherwise start over, for ever.
  @OptionalNotNull()
  @IsString()
  cursor?: string;
}
