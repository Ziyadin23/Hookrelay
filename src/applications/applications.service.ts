import { Injectable, NotFoundException } from '@nestjs/common';
import { generateApiKey } from '../auth/api-key.js';
import {
  DELETE_BATCH_SIZE,
  deleteDeliveries,
  deleteEvents,
} from '../common/delete-history.js';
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

const HOUR_MS = 60 * 60 * 1000;

/** The public shape of an application. The key hashes never leave the database layer. */
const applicationSelect = {
  id: true,
  name: true,
  apiKeyPrefix: true,
  previousKeyExpiresAt: true,
  previousKeyLastUsedAt: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.ApplicationSelect;

export type ApplicationView = Prisma.ApplicationGetPayload<{
  select: typeof applicationSelect;
}>;

/** Returned only by create and rotate-key: the one time the plaintext key is visible. */
export type ApplicationWithKey = ApplicationView & { apiKey: string };

/** An overlap that is over is not reported: the replaced key no longer works. */
function toView(application: ApplicationView): ApplicationView {
  const { previousKeyExpiresAt } = application;
  if (previousKeyExpiresAt && previousKeyExpiresAt <= new Date()) {
    return {
      ...application,
      previousKeyExpiresAt: null,
      previousKeyLastUsedAt: null,
    };
  }
  return application;
}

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
    const page = toPage(rows, query.limit);
    return { ...page, data: page.data.map(toView) };
  }

  async get(id: string): Promise<ApplicationView> {
    const application = await this.prisma.application.findUnique({
      where: { id },
      select: applicationSelect,
    });
    if (!application) throw new NotFoundException('Application not found');
    return toView(application);
  }

  async update(
    id: string,
    dto: UpdateApplicationDto,
  ): Promise<ApplicationView> {
    await this.get(id);
    const application = await this.prisma.application.update({
      where: { id },
      data: dto,
      select: applicationSelect,
    });
    return toView(application);
  }

  /**
   * Replaces the key. With `keepOldKeyHours`, the replaced one keeps working for
   * that long; without, every older key stops at once.
   *
   * One UPDATE does it all, as for signing secrets (see
   * EndpointsService.rotateSecret): `previous_api_key_hash = api_key_hash` reads
   * the key being replaced inside the statement, under the row lock. So two
   * rotations at once run one after the other, and the second one replaces the
   * key that the first one made, not the key both of them started from.
   */
  async rotateKey(
    id: string,
    keepOldKeyHours: number,
  ): Promise<ApplicationWithKey> {
    const { key, hash, prefix } = generateApiKey();
    const now = new Date();
    const keep = keepOldKeyHours > 0;
    const until = keep
      ? new Date(now.getTime() + keepOldKeyHours * HOUR_MS)
      : null;
    const rows = await this.prisma.$queryRaw<ApplicationView[]>`
      UPDATE applications
      SET previous_api_key_hash = CASE WHEN ${keep} THEN api_key_hash END,
          previous_key_expires_at = ${until},
          previous_key_last_used_at = NULL,
          api_key_hash = ${hash},
          api_key_prefix = ${prefix},
          updated_at = ${now}
      WHERE id = ${id}
      RETURNING id, name, api_key_prefix AS "apiKeyPrefix",
                previous_key_expires_at AS "previousKeyExpiresAt",
                previous_key_last_used_at AS "previousKeyLastUsedAt",
                created_at AS "createdAt", updated_at AS "updatedAt"`;
    if (rows.length === 0) {
      throw new NotFoundException('Application not found');
    }
    return { ...rows[0], apiKey: key };
  }

  /**
   * Cascades to endpoints, events, deliveries and attempts.
   *
   * The key is replaced first, with one that nobody is given, in a statement of
   * its own. From then on the application's requests get 401, so the delete
   * waits only for those already running. Otherwise a steady stream of events
   * could hold it off (#178). The price: a delete that then fails leaves the
   * application without a working key, until it is deleted or rotated again.
   *
   * Then the history goes, in batches (see delete-history.ts): the deliveries,
   * then the events. A delete that is cut off keeps what it has done, and
   * asking again goes on from there.
   *
   * What is left goes in one transaction, the deliveries first and the
   * application after: the worker's lock order (delivery row, then endpoint
   * row), so the delete waits behind a worker that is recording a failure (see
   * EndpointsService.remove).
   *
   * A delivery created after the first statement of that transaction can still
   * deadlock the two, as described there, and here in a second way too: a
   * worker that disables an endpoint locks the endpoint's row and then the
   * application's, and the delete takes them the other way round. If the delete
   * is the victim of that one, it is answered 503 and the caller asks again. If
   * the worker is, it goes back to its savepoint and still records the attempt,
   * with the endpoint left enabled (see
   * DeliveryAttemptService.disableEndpoint). `batchSize` is a parameter for
   * tests.
   */
  async remove(
    id: string,
    batchSize: number = DELETE_BATCH_SIZE,
  ): Promise<void> {
    await this.rotateKey(id, 0); // also the 404 for an unknown id
    const endpoints = await this.prisma.endpoint.findMany({
      where: { applicationId: id },
      select: { id: true },
    });
    const endpointIds = endpoints.map((endpoint) => endpoint.id);
    for (const endpointId of endpointIds) {
      await deleteDeliveries(this.prisma, batchSize, id, endpointId);
    }
    await deleteEvents(this.prisma, batchSize, id);
    await this.prisma.$transaction([
      this.prisma.delivery.deleteMany({
        // The endpoints by id as well, so that Postgres can use their index:
        // without them it reads every tenant's deliveries to find what is left
        // of these. An endpoint created since they were read goes with the
        // cascade below, as a delivery created at this moment does.
        where: {
          endpointId: { in: endpointIds },
          endpoint: { applicationId: id },
        },
      }),
      this.prisma.application.delete({ where: { id } }),
    ]);
  }
}
