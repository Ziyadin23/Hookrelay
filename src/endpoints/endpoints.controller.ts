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
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { ApiKeyGuard } from '../auth/api-key.guard.js';
import type { AuthenticatedApplication } from '../auth/authenticated-request.js';
import { CurrentApplication } from '../auth/current-application.decorator.js';
import { PaginationQueryDto } from '../common/pagination.js';
import { ResourceIdPipe } from '../common/resource-id.pipe.js';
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
  constructor(private readonly endpoints: EndpointsService) {}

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
