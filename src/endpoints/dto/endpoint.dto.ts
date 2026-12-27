import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsEnum,
  IsArray,
  IsBoolean,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUrl,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { PaginationQueryDto } from '../../common/pagination.js';
import {
  EVENT_TYPE_PATTERN,
  EVENT_TYPE_RULE,
  IsStorableText,
  OptionalNotNull,
} from '../../common/validation.js';
import { DeliveryStatus, EndpointType } from '../../generated/prisma/enums.js';

const URL_OPTIONS = {
  protocols: ['http', 'https'],
  require_protocol: true,
  // Allows http://localhost:4000 for local receivers and tests.
  // The SSRF guard in Phase 3 decides which hosts are actually allowed.
  require_tld: false,
  // fetch() refuses URLs with user:pass@, so they could never be delivered (and
  // the error message would leak the password into logs). Reject them up front.
  disallow_auth: true,
};

/** Where a TELEGRAM endpoint posts. Get the token from @BotFather. */
export class TelegramConfigDto {
  /** Bot token from @BotFather, e.g. 123456789:AAHk... Never returned by the API. */
  @Matches(/^\d+:[A-Za-z0-9_-]{20,}$/, {
    message: 'botToken must look like 123456789:AAH... (from @BotFather)',
  })
  botToken: string;

  /** Numeric chat ID (negative for groups) or @channelusername. */
  @Matches(/^(-?\d+|@[A-Za-z][A-Za-z0-9_]{4,31})$/, {
    message: 'chatId must be a numeric chat ID or @channelusername',
  })
  chatId: string;
}

const isTelegram = (dto: { type?: EndpointType }) =>
  dto.type === EndpointType.TELEGRAM;

export class CreateEndpointDto {
  /** HTTP (default) or TELEGRAM. Can't be changed later. */
  @IsOptional()
  @IsEnum(EndpointType)
  type?: EndpointType;

  /**
   * Required for HTTP endpoints.
   *
   * @example https://example.com/webhooks
   */
  @ValidateIf((dto: CreateEndpointDto) => !isTelegram(dto))
  @IsUrl(URL_OPTIONS)
  @MaxLength(2048)
  @IsStorableText() // IsUrl accepts a NUL
  url?: string;

  /** Required for TELEGRAM endpoints. */
  @ValidateIf((dto: CreateEndpointDto) => isTelegram(dto))
  @IsObject() // @ValidateNested alone silently accepts a missing object
  @ValidateNested()
  @Type(() => TelegramConfigDto)
  telegram?: TelegramConfigDto;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  @IsStorableText()
  description?: string;

  /** Omit or send [] to receive every event type. One is only sent to endpoints that name it: `hookrelay.endpoint.disabled`, when Hookrelay disables an endpoint. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @Matches(EVENT_TYPE_PATTERN, {
    each: true,
    message: `each event type ${EVENT_TYPE_RULE}`,
  })
  eventTypes?: string[];

  /** Omit for no limit (TELEGRAM endpoints default to 1/s, Telegram's own per-chat limit). */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(10_000)
  rateLimitPerSecond?: number;
}

export class UpdateEndpointDto {
  /** HTTP endpoints only. */
  @OptionalNotNull()
  @IsUrl(URL_OPTIONS)
  @MaxLength(2048)
  @IsStorableText()
  url?: string;

  /** TELEGRAM endpoints only: replaces token and chat ID together. */
  @OptionalNotNull()
  @IsObject() // @ValidateNested alone accepts an array, which has no botToken
  @ValidateNested()
  @Type(() => TelegramConfigDto)
  telegram?: TelegramConfigDto;

  /** null clears it. */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  @IsStorableText()
  description?: string | null;

  @OptionalNotNull()
  @IsArray()
  @ArrayMaxSize(100)
  @Matches(EVENT_TYPE_PATTERN, {
    each: true,
    message: `each event type ${EVENT_TYPE_RULE}`,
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
