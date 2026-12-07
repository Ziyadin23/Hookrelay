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
import { ApiKeyGuard } from '../auth/api-key.guard.js';
import type { AuthenticatedApplication } from '../auth/authenticated-request.js';
import { CurrentApplication } from '../auth/current-application.decorator.js';
import { PaginationQueryDto } from '../common/pagination.js';
import { CreateEndpointDto, UpdateEndpointDto } from './dto/endpoint.dto.js';
import { EndpointsService } from './endpoints.service.js';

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
    @Param('id') id: string,
  ) {
    return this.endpoints.get(app.id, id);
  }

  @Get(':id/secret')
  getSecret(
    @CurrentApplication() app: AuthenticatedApplication,
    @Param('id') id: string,
  ) {
    return this.endpoints.getSecret(app.id, id);
  }

  @Patch(':id')
  update(
    @CurrentApplication() app: AuthenticatedApplication,
    @Param('id') id: string,
    @Body() dto: UpdateEndpointDto,
  ) {
    return this.endpoints.update(app.id, id, dto);
  }

  @Delete(':id')
  @HttpCode(204)
  async remove(
    @CurrentApplication() app: AuthenticatedApplication,
    @Param('id') id: string,
  ): Promise<void> {
    await this.endpoints.remove(app.id, id);
  }
}
