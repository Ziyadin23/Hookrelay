import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiAcceptedResponse,
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiConflictResponse,
  ApiNotFoundResponse,
  ApiTags,
} from '@nestjs/swagger';
import { ApiKeyGuard } from '../auth/api-key.guard.js';
import type { AuthenticatedApplication } from '../auth/authenticated-request.js';
import { CurrentApplication } from '../auth/current-application.decorator.js';
import { PaginationQueryDto } from '../common/pagination.js';
import { ResourceIdPipe } from '../common/resource-id.pipe.js';
import { ReplayMissedDto } from '../events/dto/replay-missed.dto.js';
import { EventsService } from '../events/events.service.js';
import { ReplayMissedService } from '../events/replay-missed.service.js';
import {
  ApiIngestRateLimitResponse,
  IngestRateLimitGuard,
} from '../rate-limit/ingest-rate-limit.guard.js';
import {
  CreateEndpointDto,
  ListDeliveriesQueryDto,
  UpdateEndpointDto,
} from './dto/endpoint.dto.js';
import { EndpointsService } from './endpoints.service.js';

/** A malformed ID in the path is a 404, like an unknown one. */
const endpointIdPipe = new ResourceIdPipe('Endpoint');

@ApiTags('endpoints')
@ApiBearerAuth('app')
@Controller('v1/endpoints')
@UseGuards(ApiKeyGuard)
export class EndpointsController {
  constructor(
    private readonly endpoints: EndpointsService,
    private readonly events: EventsService,
    private readonly replays: ReplayMissedService,
  ) {}

  @Post()
  create(
    @CurrentApplication() app: AuthenticatedApplication,
    @Body() dto: CreateEndpointDto,
  ) {
    return this.endpoints.create(app.id, dto);
  }

  @Get()
  list(
    @CurrentApplication() app: AuthenticatedApplication,
    @Query() query: PaginationQueryDto,
  ) {
    return this.endpoints.list(app.id, query);
  }

  @Get(':id')
  get(
    @CurrentApplication() app: AuthenticatedApplication,
    @Param('id', endpointIdPipe) id: string,
  ) {
    return this.endpoints.get(app.id, id);
  }

  @Get(':id/secret')
  getSecret(
    @CurrentApplication() app: AuthenticatedApplication,
    @Param('id', endpointIdPipe) id: string,
  ) {
    return this.endpoints.getSecret(app.id, id);
  }

  @Post(':id/secret/rotate')
  @HttpCode(200)
  rotateSecret(
    @CurrentApplication() app: AuthenticatedApplication,
    @Param('id', endpointIdPipe) id: string,
  ) {
    return this.endpoints.rotateSecret(app.id, id);
  }

  /**
   * Send a test event to this endpoint only.
   *
   * @remarks Stores an event of type `hookrelay.test`, marked `isTest`, with one
   * delivery: to this endpoint, whatever types it is subscribed to. It is then
   * delivered like any other (signed, retried, in the attempt log), and a failed
   * one counts towards disabling the endpoint. Answers with the event as
   * `GET /v1/events/:id` shows it. It counts against the ingestion rate limit.
   */
  @Post(':id/test')
  @UseGuards(IngestRateLimitGuard) // after the class-level ApiKeyGuard
  @HttpCode(202)
  @ApiAcceptedResponse({
    description: 'The test event is stored; it is delivered asynchronously',
  })
  @ApiNotFoundResponse({ description: 'Endpoint not found' })
  @ApiConflictResponse({ description: 'The endpoint is disabled' })
  @ApiIngestRateLimitResponse()
  sendTest(
    @CurrentApplication() app: AuthenticatedApplication,
    @Param('id', endpointIdPipe) id: string,
  ) {
    return this.events.sendTest(app.id, id);
  }

  /**
   * Replay everything this endpoint missed since a time.
   *
   * @remarks Goes through the application's events from `since` on, oldest
   * first, a batch per call. An event the endpoint is subscribed to gets a new
   * delivery if the latest one to this endpoint `FAILED`, or if there is none
   * (it arrived while the endpoint was disabled, or before it existed).
   * Delivered and pending ones are left alone, and test events are never
   * replayed. While `nextCursor` is not null, call again with it as `cursor`,
   * and the same `since`. The endpoint's rate and concurrency limits pace the
   * sends.
   */
  @Post(':id/replay')
  @HttpCode(202)
  @ApiAcceptedResponse({
    description:
      '`replayed` new deliveries are stored; they are sent asynchronously',
  })
  @ApiBadRequestResponse({ description: 'A bad `since` or `cursor`' })
  @ApiNotFoundResponse({ description: 'Endpoint not found' })
  @ApiConflictResponse({ description: 'The endpoint is disabled' })
  replayMissed(
    @CurrentApplication() app: AuthenticatedApplication,
    @Param('id', endpointIdPipe) id: string,
    @Body() dto: ReplayMissedDto,
  ) {
    const from = { since: new Date(dto.since), cursor: dto.cursor };
    return this.replays.replayMissed(app.id, id, from);
  }

  /**
   * This endpoint's deliveries, newest first; `?status=FAILED` is its dead letters.
   *
   * @remarks `hasNewerDelivery` is true on a delivery whose event was delivered
   * to this endpoint again later (a replay), even if the filter or the page does
   * not show that later delivery.
   */
  @Get(':id/deliveries')
  listDeliveries(
    @CurrentApplication() app: AuthenticatedApplication,
    @Param('id', endpointIdPipe) id: string,
    @Query() query: ListDeliveriesQueryDto,
  ) {
    return this.endpoints.listDeliveries(app.id, id, query);
  }

  @Patch(':id')
  update(
    @CurrentApplication() app: AuthenticatedApplication,
    @Param('id', endpointIdPipe) id: string,
    @Body() dto: UpdateEndpointDto,
  ) {
    return this.endpoints.update(app.id, id, dto);
  }

  @Delete(':id')
  @HttpCode(204)
  async remove(
    @CurrentApplication() app: AuthenticatedApplication,
    @Param('id', endpointIdPipe) id: string,
  ): Promise<void> {
    await this.endpoints.remove(app.id, id);
  }
}
