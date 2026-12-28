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
  Req,
  UnsupportedMediaTypeException,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { AdminGuard } from '../auth/admin.guard.js';
import { ApiErrors } from '../common/api-errors.js';
import { PaginationQueryDto } from '../common/pagination.js';
import { ResourceIdPipe } from '../common/resource-id.pipe.js';
import { ApplicationsService } from './applications.service.js';
import {
  CreateApplicationDto,
  RotateKeyDto,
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

/**
 * A body that is not JSON is not read at all. On rotate-key that would do the
 * opposite of what was asked: `keepOldKeyHours` is lost, so the old key stops
 * at once.
 */
function refuseUnreadBody({ body, headers }: Request): void {
  const sent =
    Number(headers['content-length']) > 0 ||
    headers['transfer-encoding'] !== undefined;
  if (sent && body === undefined) {
    throw new UnsupportedMediaTypeException(
      'Send the body as JSON, with content-type: application/json',
    );
  }
}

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
   * @remarks Without a body the old key stops working at once. With
   * `keepOldKeyHours`, both keys work for that long, and `previousKeyExpiresAt`
   * says until when. Only one old key is kept: rotating again ends an earlier
   * overlap.
   */
  @Post(':id/rotate-key')
  @HttpCode(200)
  @ApiBody({ type: RotateKeyDto, required: false })
  @ApiErrors({
    400: 'The body is not valid',
    404: NOT_FOUND,
    415: 'The body is not sent as JSON',
  })
  rotateKey(
    @Param('id', applicationIdPipe) id: string,
    @Body() dto: RotateKeyDto,
    @Req() request: Request,
  ): Promise<ApplicationWithKeyResponse> {
    refuseUnreadBody(request);
    return this.applications.rotateKey(id, dto.keepOldKeyHours ?? 0);
  }

  /**
   * Delete an application.
   *
   * @remarks Its endpoints, events and deliveries are deleted with it. Its key
   * stops working first, so if the delete fails, the application is left without
   * a working key: ask again, or rotate the key.
   */
  @Delete(':id')
  @HttpCode(204)
  @ApiErrors({ 404: NOT_FOUND, 503: COLLIDED })
  async remove(@Param('id', applicationIdPipe) id: string): Promise<void> {
    await this.applications.remove(id);
  }
}
