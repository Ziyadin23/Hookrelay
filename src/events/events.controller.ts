import {
  BadRequestException,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  ApiAcceptedResponse,
  ApiBearerAuth,
  ApiBody,
  ApiConflictResponse,
  ApiHeader,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiServiceUnavailableResponse,
  ApiTags,
} from '@nestjs/swagger';
import type { Response } from 'express';
import { ApiKeyGuard } from '../auth/api-key.guard.js';
import type { AuthenticatedApplication } from '../auth/authenticated-request.js';
import { CurrentApplication } from '../auth/current-application.decorator.js';
import { ResourceIdPipe } from '../common/resource-id.pipe.js';
import {
  ApiIngestRateLimitResponse,
  IngestRateLimitGuard,
} from '../rate-limit/ingest-rate-limit.guard.js';
import { CreateEventDto, ListEventsQueryDto } from './dto/event.dto.js';
import { EventBody } from './event-body.js';
import { EventsService } from './events.service.js';

const MAX_IDEMPOTENCY_KEY_LENGTH = 255;

/** A malformed ID in the path is a 404, like an unknown one. */
const eventIdPipe = new ResourceIdPipe('Event');
const endpointIdPipe = new ResourceIdPipe('Endpoint');

@ApiTags('events')
@ApiBearerAuth('app')
@Controller('v1/events')
@UseGuards(ApiKeyGuard)
export class EventsController {
  constructor(private readonly events: EventsService) {}

  /**
   * 202 Accepted: the event is stored, delivery happens asynchronously.
   * 200 + `Idempotent-Replayed: true`: this Idempotency-Key was used in the
   * last 24h, and the original event is returned instead of a new one.
   * 422: that key was used for a different request (eventType or payload).
   * 429: this application is over its ingestion limit (a repeat with the same
   * Idempotency-Key counts too); retry after the number of seconds in Retry-After.
   */
  @Post()
  @UseGuards(IngestRateLimitGuard) // after the class-level ApiKeyGuard
  // The body is read by @EventBody(), which the OpenAPI generator can't see.
  @ApiBody({ type: CreateEventDto })
  // Swagger documents a default 201 only while a route has no response decorator
  // at all, and this route never answers 201: so the real ones are listed.
  @ApiAcceptedResponse({
    description: 'The event is stored; it is delivered asynchronously',
  })
  @ApiOkResponse({
    description:
      'This Idempotency-Key was used in the last 24h: the original event is returned instead of a new one',
    headers: {
      'Idempotent-Replayed': {
        description: 'Always true',
        schema: { type: 'string', enum: ['true'] },
      },
    },
  })
  @ApiIngestRateLimitResponse()
  @ApiHeader({
    name: 'Idempotency-Key',
    required: false,
    description:
      'Repeat within 24h to get the original event back instead of a duplicate; reusing it with a different body is a 422',
  })
  async create(
    @CurrentApplication() app: AuthenticatedApplication,
    @EventBody() dto: CreateEventDto,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    if (
      idempotencyKey !== undefined &&
      (idempotencyKey.length === 0 ||
        idempotencyKey.length > MAX_IDEMPOTENCY_KEY_LENGTH)
    ) {
      throw new BadRequestException(
        `Idempotency-Key must be 1-${MAX_IDEMPOTENCY_KEY_LENGTH} characters`,
      );
    }
    const { event, replayed } = await this.events.create(
      app.id,
      dto,
      idempotencyKey,
    );
    res.status(replayed ? 200 : 202);
    if (replayed) res.setHeader('Idempotent-Replayed', 'true');
    return event;
  }

  @Get()
  list(
    @CurrentApplication() app: AuthenticatedApplication,
    @Query() query: ListEventsQueryDto,
  ) {
    return this.events.list(app.id, query);
  }

  @Get(':id')
  get(
    @CurrentApplication() app: AuthenticatedApplication,
    @Param('id', eventIdPipe) id: string,
  ) {
    return this.events.get(app.id, id);
  }

  /** 202: new deliveries are queued. */
  @Post(':id/replay')
  @HttpCode(202)
  replayFailed(
    @CurrentApplication() app: AuthenticatedApplication,
    @Param('id', eventIdPipe) id: string,
  ) {
    return this.events.replayFailed(app.id, id);
  }

  @Post(':id/endpoints/:endpointId/replay')
  @HttpCode(202)
  replayToEndpoint(
    @CurrentApplication() app: AuthenticatedApplication,
    @Param('id', eventIdPipe) id: string,
    @Param('endpointId', endpointIdPipe) endpointId: string,
  ) {
    return this.events.replayToEndpoint(app.id, id, endpointId);
  }

  /**
   * Try a waiting delivery now.
   *
   * @remarks A failed delivery can wait hours for its next attempt. This brings
   * that attempt forward, for the latest delivery of this event to this
   * endpoint. No attempt is added, and the rest of the retry schedule stays.
   * The endpoint's rate and concurrency limits still apply. Answers with the
   * delivery.
   */
  @Post(':id/endpoints/:endpointId/retry')
  @HttpCode(202)
  @ApiAcceptedResponse({
    description: 'The attempt is made as soon as possible',
  })
  @ApiNotFoundResponse({ description: 'Event or endpoint not found' })
  @ApiConflictResponse({
    description:
      'The endpoint is disabled, or no retry is waiting: the delivery has finished, or its next attempt is already due',
  })
  @ApiServiceUnavailableResponse({
    description: 'Redis did not confirm the retry; try again',
  })
  retryNow(
    @CurrentApplication() app: AuthenticatedApplication,
    @Param('id', eventIdPipe) id: string,
    @Param('endpointId', endpointIdPipe) endpointId: string,
  ) {
    return this.events.retryNow(app.id, id, endpointId);
  }

  @Get(':id/attempts')
  listAttempts(
    @CurrentApplication() app: AuthenticatedApplication,
    @Param('id', eventIdPipe) id: string,
  ) {
    return this.events.listAttempts(app.id, id);
  }
}
