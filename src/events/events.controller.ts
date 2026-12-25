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
  ApiHeader,
  ApiOkResponse,
  ApiTags,
} from '@nestjs/swagger';
import type { Response } from 'express';
import { ApiKeyGuard } from '../auth/api-key.guard.js';
import type { AuthenticatedApplication } from '../auth/authenticated-request.js';
import { CurrentApplication } from '../auth/current-application.decorator.js';
import { ApiErrors } from '../common/api-errors.js';
import { ResourceIdPipe } from '../common/resource-id.pipe.js';
import {
  ApiIngestRateLimitResponse,
  IngestRateLimitGuard,
} from '../rate-limit/ingest-rate-limit.guard.js';
import { DeliveryResponse } from './dto/delivery.response.js';
import { CreateEventDto, ListEventsQueryDto } from './dto/event.dto.js';
import {
  AttemptListResponse,
  EventListResponse,
  EventResponse,
  EventWithDeliveriesResponse,
  ReplayFailedResponse,
} from './dto/event.response.js';
import { EventBody } from './event-body.js';
import { EventsService } from './events.service.js';

const MAX_IDEMPOTENCY_KEY_LENGTH = 255;

/** A malformed ID in the path is a 404, like an unknown one. */
const eventIdPipe = new ResourceIdPipe('Event');
const endpointIdPipe = new ResourceIdPipe('Endpoint');

const NOT_FOUND = 'No event of yours with this ID';
const EITHER_NOT_FOUND = 'No event, or no endpoint, of yours with this ID';

@ApiTags('events')
@ApiBearerAuth('app')
@ApiErrors({ 401: 'The API key is missing or wrong' })
@Controller('v1/events')
@UseGuards(ApiKeyGuard)
export class EventsController {
  constructor(private readonly events: EventsService) {}

  /**
   * Send an event.
   *
   * @remarks It is delivered to every enabled endpoint that subscribes to its
   * type.
   *
   * - 202 Accepted: the event is stored, delivery happens asynchronously.
   * - 200 + `Idempotent-Replayed: true`: this Idempotency-Key was used in the
   * last 24h, and the original event is returned instead of a new one.
   * - 422: that key was used for a different request (eventType or payload).
   * - 429: this application is over its ingestion limit (a repeat with the same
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
    type: EventResponse,
  })
  @ApiOkResponse({
    type: EventResponse,
    description:
      'This Idempotency-Key was used in the last 24h: the original event is returned instead of a new one',
    headers: {
      'Idempotent-Replayed': {
        description: 'Always true',
        schema: { type: 'string', enum: ['true'] },
      },
    },
  })
  @ApiErrors({
    400: 'The body or the Idempotency-Key is not valid',
    413: 'The body is over 256 KB',
    422: 'The Idempotency-Key was already used for a different event',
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
  ): Promise<EventResponse> {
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

  /** List events, newest first. */
  @Get()
  @ApiErrors({ 400: '`eventType`, `limit` or `cursor` is not valid' })
  list(
    @CurrentApplication() app: AuthenticatedApplication,
    @Query() query: ListEventsQueryDto,
  ): Promise<EventListResponse> {
    return this.events.list(app.id, query);
  }

  /** Get an event and its deliveries. */
  @Get(':id')
  @ApiErrors({ 404: NOT_FOUND })
  get(
    @CurrentApplication() app: AuthenticatedApplication,
    @Param('id', eventIdPipe) id: string,
  ): Promise<EventWithDeliveriesResponse> {
    return this.events.get(app.id, id);
  }

  /**
   * Replay an event where it failed.
   *
   * @remarks A new delivery, with a fresh retry schedule, to every endpoint
   * whose latest delivery of this event FAILED. 202: new deliveries are queued.
   * Disabled endpoints are skipped and listed.
   */
  @Post(':id/replay')
  @HttpCode(202)
  @ApiErrors({ 404: NOT_FOUND })
  replayFailed(
    @CurrentApplication() app: AuthenticatedApplication,
    @Param('id', eventIdPipe) id: string,
  ): Promise<ReplayFailedResponse> {
    return this.events.replayFailed(app.id, id);
  }

  /**
   * Replay an event to one endpoint.
   *
   * @remarks Whatever happened before, also to an endpoint added after the
   * event.
   */
  @Post(':id/endpoints/:endpointId/replay')
  @HttpCode(202)
  @ApiErrors({
    404: EITHER_NOT_FOUND,
    409: 'The endpoint is disabled, or a delivery of this event to it is still in progress',
  })
  replayToEndpoint(
    @CurrentApplication() app: AuthenticatedApplication,
    @Param('id', eventIdPipe) id: string,
    @Param('endpointId', endpointIdPipe) endpointId: string,
  ): Promise<DeliveryResponse> {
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
    type: DeliveryResponse,
  })
  @ApiErrors({
    404: EITHER_NOT_FOUND,
    409: 'The endpoint is disabled, or no retry is waiting: the delivery has finished, or its next attempt is already due',
    503: 'Redis did not confirm the retry; try again',
  })
  retryNow(
    @CurrentApplication() app: AuthenticatedApplication,
    @Param('id', eventIdPipe) id: string,
    @Param('endpointId', endpointIdPipe) endpointId: string,
  ): Promise<DeliveryResponse> {
    return this.events.retryNow(app.id, id, endpointId);
  }

  /** Get every delivery attempt of an event. */
  @Get(':id/attempts')
  @ApiErrors({ 404: NOT_FOUND })
  listAttempts(
    @CurrentApplication() app: AuthenticatedApplication,
    @Param('id', eventIdPipe) id: string,
  ): Promise<AttemptListResponse> {
    return this.events.listAttempts(app.id, id);
  }
}
