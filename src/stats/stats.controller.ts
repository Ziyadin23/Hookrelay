import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { ApiKeyGuard } from '../auth/api-key.guard.js';
import type { AuthenticatedApplication } from '../auth/authenticated-request.js';
import { CurrentApplication } from '../auth/current-application.decorator.js';
import { ApiErrors } from '../common/api-errors.js';
import { StatsQueryDto } from './dto/stats.dto.js';
import { StatsResponse } from './dto/stats.response.js';
import { StatsService } from './stats.service.js';

@ApiTags('stats')
@ApiBearerAuth('app')
@ApiErrors({ 401: 'The API key is missing or wrong' })
@Controller('v1/stats')
@UseGuards(ApiKeyGuard)
export class StatsController {
  constructor(private readonly stats: StatsService) {}

  /**
   * Is everything being delivered, and what needs attention?
   *
   * @remarks Counts the deliveries created in the last `hours`, in total and per
   * time bucket, with the p50 and p95 time to success. Lists the endpoints with
   * dead letters, with deliveries being retried, or that Hookrelay disabled, and
   * says since when a delivery has been waiting for its first attempt. Test
   * sends are not counted.
   */
  @Get()
  @ApiErrors({
    400: '`hours` is not a whole number from 1 to 168',
    503:
      'Counting took too long (ask for fewer hours), or too many statistics ' +
      'are being computed (try again in a moment)',
  })
  overview(
    @CurrentApplication() app: AuthenticatedApplication,
    @Query() query: StatsQueryDto,
  ): Promise<StatsResponse> {
    return this.stats.overview(app.id, query.hours);
  }
}
