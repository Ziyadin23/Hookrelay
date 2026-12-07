import {
  ArrayMaxSize,
  IsEnum,
  IsArray,
  IsBoolean,
  IsInt,
  IsOptional,
  IsString,
  IsUrl,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { PaginationQueryDto } from '../../common/pagination.js';
import {
  EVENT_TYPE_PATTERN,
  OptionalNotNull,
} from '../../common/validation.js';
import { DeliveryStatus } from '../../generated/prisma/enums.js';

const URL_OPTIONS = {
  protocols: ['http', 'https'],
  require_protocol: true,
  // Allows http://localhost:4000 for local receivers and tests.
  // The SSRF guard in Phase 3 decides which hosts are actually allowed.
  require_tld: false,
};

export class CreateEndpointDto {
  @IsUrl(URL_OPTIONS)
  @MaxLength(2048)
  url: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;

  /** Omit or send [] to receive every event type. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @Matches(EVENT_TYPE_PATTERN, {
    each: true,
    message: 'each event type must match ^[a-zA-Z0-9_.-]{1,100}$',
  })
  eventTypes?: string[];

  /** Omit for no limit. */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(10_000)
  rateLimitPerSecond?: number;
}

export class UpdateEndpointDto {
  @OptionalNotNull()
  @IsUrl(URL_OPTIONS)
  @MaxLength(2048)
  url?: string;

  /** null clears it. */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string | null;

  @OptionalNotNull()
  @IsArray()
  @ArrayMaxSize(100)
  @Matches(EVENT_TYPE_PATTERN, {
    each: true,
    message: 'each event type must match ^[a-zA-Z0-9_.-]{1,100}$',
  })
  eventTypes?: string[];

  @OptionalNotNull()
  @IsBoolean()
  enabled?: boolean;

  /** null removes the limit. */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(10_000)
  rateLimitPerSecond?: number | null;
}

export class ListDeliveriesQueryDto extends PaginationQueryDto {
  @IsOptional()
  @IsEnum(DeliveryStatus)
  status?: DeliveryStatus;
}
