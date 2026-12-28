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
import { ApiAcceptedResponse, ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { ApiKeyGuard } from '../auth/api-key.guard.js';
import type { AuthenticatedApplication } from '../auth/authenticated-request.js';
import { CurrentApplication } from '../auth/current-application.decorator.js';
import { ApiErrors } from '../common/api-errors.js';
import { PaginationQueryDto } from '../common/pagination.js';
import { ResourceIdPipe } from '../common/resource-id.pipe.js';
import {
  EventWithDeliveriesResponse,
  ReplayMissedResponse,
} from '../events/dto/event.response.js';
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
import {
  CreatedEndpointResponse,
  EndpointDeliveryListResponse,
  EndpointListResponse,
  EndpointResponse,
  EndpointSecretResponse,
  RotatedSecretResponse,
} from './dto/endpoint.response.js';
import { EndpointsService } from './endpoints.service.js';

/** A malformed ID in the path is a 404, like an unknown one. */
const endpointIdPipe = new ResourceIdPipe('Endpoint');

const NOT_FOUND = 'No endpoint of yours with this ID';
const DISABLED = 'The endpoint is disabled';
const BAD_BODY = 'The body is not valid, or the URL is not allowed';

@ApiTags('endpoints')
@ApiBearerAuth('app')
@ApiErrors({ 401: 'The API key is missing or wrong' })
@Controller('v1/endpoints')
@UseGuards(ApiKeyGuard)
export class EndpointsController {
  constructor(
    private readonly endpoints: EndpointsService,
    private readonly events: EventsService,
    private readonly replays: ReplayMissedService,
  ) {}

  /**
   * Register an endpoint.
   *
   * @remarks The answer holds its signing secret, which verifies the webhooks.
   */
  @Post()
  @ApiErrors({
    400: BAD_BODY,
    409: 'The application has as many endpoints as it is allowed',
  })
  create(
    @CurrentApplication() app: AuthenticatedApplication,
    @Body() dto: CreateEndpointDto,
  ): Promise<CreatedEndpointResponse> {
    return this.endpoints.create(app.id, dto);
  }

  /** List endpoints, newest first. */
  @Get()
  @ApiErrors({ 400: '`limit` or `cursor` is not valid' })
  list(
    @CurrentApplication() app: AuthenticatedApplication,
    @Query() query: PaginationQueryDto,
  ): Promise<EndpointListResponse> {
    return this.endpoints.list(app.id, query);
  }

  /** Get an endpoint. */
  @Get(':id')
  @ApiErrors({ 404: NOT_FOUND })
  get(
    @CurrentApplication() app: AuthenticatedApplication,
    @Param('id', endpointIdPipe) id: string,
  ): Promise<EndpointResponse> {
    return this.endpoints.get(app.id, id);
  }

  /** Get the signing secret. */
  @Get(':id/secret')
  @ApiErrors({ 404: NOT_FOUND })
  getSecret(
    @CurrentApplication() app: AuthenticatedApplication,
    @Param('id', endpointIdPipe) id: string,
  ): Promise<EndpointSecretResponse> {
    return this.endpoints.getSecret(app.id, id);
  }

  /**
   * Replace the signing secret.
   *
   * @remarks The replaced secret keeps signing alongside the new one for 24
   * hours. Only one old secret is kept: rotating again ends that for it.
   */
  @Post(':id/secret/rotate')
  @HttpCode(200)
  @ApiErrors({ 404: NOT_FOUND })
  rotateSecret(
    @CurrentApplication() app: AuthenticatedApplication,
    @Param('id', endpointIdPipe) id: string,
  ): Promise<RotatedSecretResponse> {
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
    type: EventWithDeliveriesResponse,
  })
  @ApiErrors({ 404: NOT_FOUND, 409: DISABLED })
  @ApiIngestRateLimitResponse()
  sendTest(
    @CurrentApplication() app: AuthenticatedApplication,
    @Param('id', endpointIdPipe) id: string,
  ): Promise<EventWithDeliveriesResponse> {
    return this.events.sendTest(app.id, id);
  }

  /**
   * Replay everything this endpoint missed since a time.
   *
   * @remarks Goes through the application's events from `since` on, oldest
   * first, a batch per call. An event the endpoint is subscribed to gets a new
   * delivery if the latest one to this endpoint `FAILED`, or if there is none
   * (it arrived while the endpoint was disabled, or before it existed).
   * Delivered and pending ones are left alone. Test events are never replayed,
   * nor is an event that says this endpoint was disabled. While `nextCursor` is
   * not null, call again with it as `cursor`, and the same `since`. The
   * endpoint's rate and concurrency limits pace the sends.
   */
  @Post(':id/replay')
  @HttpCode(202)
  @ApiAcceptedResponse({
    description:
      '`replayed` new deliveries are stored; they are sent asynchronously',
    type: ReplayMissedResponse,
  })
  @ApiErrors({
    400: 'A bad `since` or `cursor`',
    404: NOT_FOUND,
    409: DISABLED,
  })
  replayMissed(
    @CurrentApplication() app: AuthenticatedApplication,
    @Param('id', endpointIdPipe) id: string,
    @Body() dto: ReplayMissedDto,
  ): Promise<ReplayMissedResponse> {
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
  @ApiErrors({
    400: '`status`, `limit` or `cursor` is not valid',
    404: NOT_FOUND,
  })
  listDeliveries(
    @CurrentApplication() app: AuthenticatedApplication,
    @Param('id', endpointIdPipe) id: string,
    @Query() query: ListDeliveriesQueryDto,
  ): Promise<EndpointDeliveryListResponse> {
    return this.endpoints.listDeliveries(app.id, id, query);
  }

  /**
   * Change an endpoint.
   *
   * @remarks Only the fields you send change. Enabling a disabled endpoint
   * resets its count of failures.
   */
  @Patch(':id')
  @ApiErrors({ 400: BAD_BODY, 404: NOT_FOUND })
  update(
    @CurrentApplication() app: AuthenticatedApplication,
    @Param('id', endpointIdPipe) id: string,
    @Body() dto: UpdateEndpointDto,
  ): Promise<EndpointResponse> {
    return this.endpoints.update(app.id, id, dto);
  }

  /**
   * Delete an endpoint.
   *
   * @remarks Its deliveries are deleted with it.
   */
  @Delete(':id')
  @HttpCode(204)
  @ApiErrors({
    404: NOT_FOUND,
    503: 'The delete collided with a delivery being recorded and nothing was deleted: try again after Retry-After',
  })
  async remove(
    @CurrentApplication() app: AuthenticatedApplication,
    @Param('id', endpointIdPipe) id: string,
  ): Promise<void> {
    await this.endpoints.remove(app.id, id);
  }
}
