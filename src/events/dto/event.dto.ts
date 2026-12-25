import { IsObject, IsOptional, Matches } from 'class-validator';
import { PaginationQueryDto } from '../../common/pagination.js';
import {
  EVENT_TYPE_PATTERN,
  EVENT_TYPE_RULE,
  IsStorableJson,
} from '../../common/validation.js';

export class CreateEventDto {
  /**
   * What happened, such as `order.paid`. Endpoints subscribe to event types.
   *
   * @example order.paid
   */
  @Matches(EVENT_TYPE_PATTERN, { message: `eventType ${EVENT_TYPE_RULE}` })
  eventType: string;

  /**
   * Any JSON object. Delivered to receivers as `data`, exactly as sent. At most 64 levels deep; no string or key may contain U+0000 (NUL) or an unpaired surrogate, and no key may be "__proto__", and no number may be out of range (such as 1e999).
   *
   * @example { "orderId": 1001, "amount": 4999 }
   */
  // Validated by EventBodyPipe, not by the global ValidationPipe, which would
  // drop keys from it. class-validator only checks the decorators below.
  @IsObject()
  @IsStorableJson()
  payload: Record<string, unknown>;
}

export class ListEventsQueryDto extends PaginationQueryDto {
  @IsOptional()
  @Matches(EVENT_TYPE_PATTERN, { message: `eventType ${EVENT_TYPE_RULE}` })
  eventType?: string;
}
