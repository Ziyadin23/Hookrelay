import { Injectable, NotFoundException } from '@nestjs/common';
import { generateApiKey } from '../auth/api-key.js';
import {
  Page,
  pageArgs,
  PaginationQueryDto,
  toPage,
} from '../common/pagination.js';
import { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  CreateApplicationDto,
  UpdateApplicationDto,
} from './dto/application.dto.js';

/** The public shape of an application. The key hash never leaves the database layer. */
const applicationSelect = {
  id: true,
  name: true,
  apiKeyPrefix: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.ApplicationSelect;

export type ApplicationView = Prisma.ApplicationGetPayload<{
  select: typeof applicationSelect;
}>;

/** Returned only by create and rotate-key: the one time the plaintext key is visible. */
export type ApplicationWithKey = ApplicationView & { apiKey: string };

@Injectable()
export class ApplicationsService {
  constructor(private readonly prisma: PrismaService) {}

  async create(dto: CreateApplicationDto): Promise<ApplicationWithKey> {
    const { key, hash, prefix } = generateApiKey();
    const application = await this.prisma.application.create({
      data: { name: dto.name, apiKeyHash: hash, apiKeyPrefix: prefix },
      select: applicationSelect,
    });
    return { ...application, apiKey: key };
  }

  async list(query: PaginationQueryDto): Promise<Page<ApplicationView>> {
    const rows = await this.prisma.application.findMany({
      select: applicationSelect,
      ...pageArgs(query, {}), // every application: this list is admin-only
    });
    return toPage(rows, query.limit);
  }

  async get(id: string): Promise<ApplicationView> {
    const application = await this.prisma.application.findUnique({
      where: { id },
      select: applicationSelect,
    });
    if (!application) throw new NotFoundException('Application not found');
    return application;
  }

  async update(
    id: string,
    dto: UpdateApplicationDto,
  ): Promise<ApplicationView> {
    await this.get(id);
    return this.prisma.application.update({
      where: { id },
      data: dto,
      select: applicationSelect,
    });
  }

  /** Replaces the key. The old key stops working immediately. */
  async rotateKey(id: string): Promise<ApplicationWithKey> {
    await this.get(id);
    const { key, hash, prefix } = generateApiKey();
    const application = await this.prisma.application.update({
      where: { id },
      data: { apiKeyHash: hash, apiKeyPrefix: prefix },
      select: applicationSelect,
    });
    return { ...application, apiKey: key };
  }

  /**
   * Cascades to endpoints, events, deliveries and attempts. The application's
   * deliveries are deleted first and the application after, in one transaction:
   * the worker's lock order (delivery row, then endpoint row), so the delete
   * cannot deadlock with a worker recording a failure (see
   * EndpointsService.remove). What is left for the cascade then locks endpoint
   * rows, event rows and the application row, none of which a worker holds
   * while waiting for a delivery row.
   */
  async remove(id: string): Promise<void> {
    await this.get(id);
    await this.prisma.$transaction([
      this.prisma.delivery.deleteMany({
        where: { endpoint: { applicationId: id } },
      }),
      this.prisma.application.delete({ where: { id } }),
    ]);
  }
}
