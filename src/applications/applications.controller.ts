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
import { PaginationQueryDto } from '../common/pagination.js';
import { ApplicationsService } from './applications.service.js';
import {
  CreateApplicationDto,
  UpdateApplicationDto,
} from './dto/application.dto.js';

/** Tenant management. Admin-only: an app's own key can't create the app. */
@ApiTags('applications')
@ApiBearerAuth('admin')
@Controller('v1/applications')
@UseGuards(AdminGuard)
export class ApplicationsController {
  constructor(private readonly applications: ApplicationsService) {}

  @Post()
  create(@Body() dto: CreateApplicationDto) {
    return this.applications.create(dto);
  }

  @Get()
  list(@Query() query: PaginationQueryDto) {
    return this.applications.list(query);
  }

  @Get(':id')
  get(@Param('id') id: string) {
    return this.applications.get(id);
  }

  @Patch(':id')
  update(@Param('id') id: string, @Body() dto: UpdateApplicationDto) {
    return this.applications.update(id, dto);
  }

  @Post(':id/rotate-key')
  @HttpCode(200)
  rotateKey(@Param('id') id: string) {
    return this.applications.rotateKey(id);
  }

  @Delete(':id')
  @HttpCode(204)
  async remove(@Param('id') id: string): Promise<void> {
    await this.applications.remove(id);
  }
}
