import { IsObject, IsOptional, Matches } from 'class-validator';
import { PaginationQueryDto } from '../../common/pagination.js';
import { EVENT_TYPE_PATTERN, IsStorableJson } from '../../common/validation.js';

export class CreateEventDto {
  @Matches(EVENT_TYPE_PATTERN, {
    message: 'eventType must match ^[a-zA-Z0-9_.-]{1,100}$',
  })
  eventType: string;

  /** Any JSON object. Delivered to receivers as `data`, exactly as sent. At most 64 levels deep; no string or key may contain U+0000 (NUL) or an unpaired surrogate, and no key may be "__proto__", and no number may be out of range (such as 1e999). */
  // Validated by EventBodyPipe, not by the global ValidationPipe, which would
  // drop keys from it. class-validator only checks the decorators below.
  @IsObject()
  @IsStorableJson()
  payload: Record<string, unknown>;
}

export class ListEventsQueryDto extends PaginationQueryDto {
  @IsOptional()
  @Matches(EVENT_TYPE_PATTERN)
  eventType?: string;
}
