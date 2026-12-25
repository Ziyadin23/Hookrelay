import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiServiceUnavailableResponse,
  ApiTags,
} from '@nestjs/swagger';
import { ApiKeyGuard } from '../auth/api-key.guard.js';
import type { AuthenticatedApplication } from '../auth/authenticated-request.js';
import { CurrentApplication } from '../auth/current-application.decorator.js';
import { StatsQueryDto } from './dto/stats.dto.js';
import { StatsService } from './stats.service.js';

@ApiTags('stats')
@ApiBearerAuth('app')
@Controller('v1/stats')
@UseGuards(ApiKeyGuard)
export class StatsController {
  constructor(private readonly stats: StatsService) {}

  /**
   * Is everything being delivered, and if not, what needs attention?
   *
   * @remarks About the deliveries created in the last `hours` hours: how many
   * succeeded, failed or are pending, in total and per time bucket; the p50 and
   * p95 of the time from creation to completion of those that succeeded; the
   * endpoints with dead letters that no later delivery has replaced, and the
   * disabled endpoints (at most 10 of each, with how many there are). Test
   * sends are not counted.
   */
  @Get()
  @ApiOkResponse({ description: 'The statistics' })
  @ApiServiceUnavailableResponse({
    description: 'Counting took too long; ask for fewer hours',
  })
  overview(
    @CurrentApplication() app: AuthenticatedApplication,
    @Query() query: StatsQueryDto,
  ) {
    return this.stats.overview(app.id, query.hours);
  }
}
