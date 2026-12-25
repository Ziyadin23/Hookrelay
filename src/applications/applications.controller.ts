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
import { AdminGuard } from '../auth/admin.guard.js';
import { ApiErrors } from '../common/api-errors.js';
import { PaginationQueryDto } from '../common/pagination.js';
import { ResourceIdPipe } from '../common/resource-id.pipe.js';
import { ApplicationsService } from './applications.service.js';
import {
  CreateApplicationDto,
  UpdateApplicationDto,
} from './dto/application.dto.js';
import {
  ApplicationListResponse,
  ApplicationResponse,
  ApplicationWithKeyResponse,
} from './dto/application.response.js';

/** A malformed ID in the path is a 404, like an unknown one. */
const applicationIdPipe = new ResourceIdPipe('Application');

const NOT_FOUND = 'No application with this ID';
const COLLIDED =
  'The delete collided with a delivery being recorded and nothing was deleted: try again after Retry-After';

/** Tenant management. Admin-only: an app's own key can't create the app. */
@ApiTags('applications')
@ApiBearerAuth('admin')
@ApiErrors({ 401: 'The admin key is missing or wrong' })
@Controller('v1/applications')
@UseGuards(AdminGuard)
export class ApplicationsController {
  constructor(private readonly applications: ApplicationsService) {}

  /**
   * Create an application.
   *
   * @remarks The answer holds its API key, this one time.
   */
  @Post()
  @ApiErrors({ 400: 'The body is not valid' })
  create(
    @Body() dto: CreateApplicationDto,
  ): Promise<ApplicationWithKeyResponse> {
    return this.applications.create(dto);
  }

  /** List applications, newest first. */
  @Get()
  @ApiErrors({ 400: '`limit` or `cursor` is not valid' })
  list(@Query() query: PaginationQueryDto): Promise<ApplicationListResponse> {
    return this.applications.list(query);
  }

  /** Get an application. */
  @Get(':id')
  @ApiErrors({ 404: NOT_FOUND })
  get(
    @Param('id', applicationIdPipe) id: string,
  ): Promise<ApplicationResponse> {
    return this.applications.get(id);
  }

  /** Rename an application. */
  @Patch(':id')
  @ApiErrors({ 400: 'The body is not valid', 404: NOT_FOUND })
  update(
    @Param('id', applicationIdPipe) id: string,
    @Body() dto: UpdateApplicationDto,
  ): Promise<ApplicationResponse> {
    return this.applications.update(id, dto);
  }

  /**
   * Replace the API key.
   *
   * @remarks The old key stops working at once.
   */
  @Post(':id/rotate-key')
  @HttpCode(200)
  @ApiErrors({ 404: NOT_FOUND })
  rotateKey(
    @Param('id', applicationIdPipe) id: string,
  ): Promise<ApplicationWithKeyResponse> {
    return this.applications.rotateKey(id);
  }

  /**
   * Delete an application.
   *
   * @remarks Its endpoints, events and deliveries are deleted with it.
   */
  @Delete(':id')
  @HttpCode(204)
  @ApiErrors({ 404: NOT_FOUND, 503: COLLIDED })
  async remove(@Param('id', applicationIdPipe) id: string): Promise<void> {
    await this.applications.remove(id);
  }
}
