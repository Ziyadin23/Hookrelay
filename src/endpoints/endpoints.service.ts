import {
  BadRequestException,
  ConflictException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  DELETE_BATCH_SIZE,
  deleteDeliveries,
} from '../common/delete-history.js';
import {
  Page,
  pageArgs,
  PaginationQueryDto,
  toPage,
} from '../common/pagination.js';
import { EnvironmentVariables } from '../config/env.validation.js';
import { SecretDecryptionError } from '../crypto/secret-box.js';
import { SecretCipher } from '../crypto/secret-cipher.js';
import { Prisma } from '../generated/prisma/client.js';
import { EndpointType } from '../generated/prisma/enums.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { BlockedUrlError, UrlPolicy } from '../security/url-policy.js';
import { generateEndpointSecret } from '../signing/secret.js';
import {
  CreateEndpointDto,
  ListDeliveriesQueryDto,
  UpdateEndpointDto,
} from './dto/endpoint.dto.js';

/** How long the old secret keeps signing after a rotation. */
export const SECRET_ROTATION_OVERLAP_MS = 24 * 60 * 60 * 1000;

/**
 * `disabledReason` when a person switched an endpoint off; every other reason is
 * Hookrelay's own. The statistics tell the two apart by it.
 */
export const MANUAL_DISABLE_REASON = 'Disabled manually';

const deliverySelect = {
  id: true,
  eventId: true,
  status: true,
  attemptCount: true,
  nextAttemptAt: true,
  lastError: true,
  isReplay: true,
  completedAt: true,
  createdAt: true,
  event: { select: { eventType: true } },
} satisfies Prisma.DeliverySelect;

/** Everything except the signing secret, which has its own route. */
const endpointSelect = {
  id: true,
  type: true,
  url: true,
  telegramChatId: true,
  description: true,
  eventTypes: true,
  enabled: true,
  disabledReason: true,
  disabledAt: true,
  consecutiveFailures: true,
  rateLimitPerSecond: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.EndpointSelect;

export type EndpointView = Prisma.EndpointGetPayload<{
  select: typeof endpointSelect;
}>;

/**
 * Every method takes the caller's applicationId and every query filters by it.
 * Another tenant's endpoint is reported as "not found" (404, not 403) so callers
 * can't even learn that it exists.
 */
@Injectable()
export class EndpointsService {
  private readonly logger = new Logger(EndpointsService.name);
  private readonly maxEndpoints: number;

  constructor(
    private readonly prisma: PrismaService,
    private readonly urlPolicy: UrlPolicy,
    private readonly cipher: SecretCipher,
    config: ConfigService<EnvironmentVariables, true>,
  ) {
    this.maxEndpoints = config.get('MAX_ENDPOINTS_PER_APPLICATION', {
      infer: true,
    });
  }

  async create(
    applicationId: string,
    dto: CreateEndpointDto,
  ): Promise<EndpointView & { secret: string }> {
    const type = dto.type ?? EndpointType.HTTP;
    const telegram = type === EndpointType.TELEGRAM;
    if (telegram && dto.url !== undefined) {
      throw new BadRequestException('url is not used by TELEGRAM endpoints');
    }
    if (!telegram && dto.telegram !== undefined) {
      throw new BadRequestException('telegram is only for TELEGRAM endpoints');
    }
    if (dto.url !== undefined) {
      await this.assertUrlAllowed(dto.url, applicationId);
    }

    // Stored encrypted (ADR 0011); the caller gets the plain secret.
    const secret = generateEndpointSecret();
    const endpoint = await this.prisma.$transaction(async (tx) => {
      await this.assertRoomForAnotherEndpoint(tx, applicationId);
      return tx.endpoint.create({
        data: {
          applicationId,
          type,
          url: dto.url,
          telegramBotToken:
            dto.telegram &&
            this.cipher.encrypt(dto.telegram.botToken, applicationId),
          telegramChatId: dto.telegram?.chatId,
          description: dto.description,
          eventTypes: unique(dto.eventTypes ?? []),
          // Telegram allows a bot about one message per second per chat.
          rateLimitPerSecond:
            dto.rateLimitPerSecond ?? (telegram ? 1 : undefined),
          secret: this.cipher.encrypt(secret, applicationId),
        },
        select: endpointSelect,
      });
    });
    return { ...endpoint, secret };
  }

  /**
   * Refuses the endpoint that would go over MAX_ENDPOINTS_PER_APPLICATION (409:
   * the request is fine, the application's current state is what stops it).
   * Only new endpoints are refused; an application that is already over the
   * limit keeps what it has.
   *
   * Two creates must not both count `max - 1` and both insert, so the
   * application row is locked first (FOR NO KEY UPDATE) and the creates queue
   * on it, one at a time. It does not block events: ingestion only takes
   * FOR KEY SHARE on that row (the foreign key), which does not conflict, so
   * nothing is added to the event path. Creating an endpoint is rare.
   */
  private async assertRoomForAnotherEndpoint(
    tx: Prisma.TransactionClient,
    applicationId: string,
  ): Promise<void> {
    await tx.$queryRaw`
      SELECT id FROM applications WHERE id = ${applicationId} FOR NO KEY UPDATE`;
    const existing = await tx.endpoint.count({ where: { applicationId } });
    if (existing >= this.maxEndpoints) {
      throw new ConflictException(
        `An application can have at most ${this.maxEndpoints} endpoints; delete one first`,
      );
    }
  }

  async list(
    applicationId: string,
    query: PaginationQueryDto,
  ): Promise<Page<EndpointView>> {
    const rows = await this.prisma.endpoint.findMany({
      select: endpointSelect,
      ...pageArgs(query, { applicationId }),
    });
    return toPage(rows, query.limit);
  }

  async get(applicationId: string, id: string): Promise<EndpointView> {
    const endpoint = await this.prisma.endpoint.findFirst({
      where: { id, applicationId },
      select: endpointSelect,
    });
    if (!endpoint) throw new NotFoundException('Endpoint not found');
    return endpoint;
  }

  async getSecret(
    applicationId: string,
    id: string,
  ): Promise<{ secret: string }> {
    const endpoint = await this.prisma.endpoint.findFirst({
      where: { id, applicationId },
      select: { secret: true },
    });
    if (!endpoint) throw new NotFoundException('Endpoint not found');
    try {
      return { secret: this.cipher.decrypt(endpoint.secret, applicationId) };
    } catch (error) {
      if (!(error instanceof SecretDecryptionError)) throw error;
      // Our fault, not the caller's: the log says what to check, and the
      // answer says only that it failed.
      this.logger.error(
        { applicationId, endpointId: id },
        'cannot decrypt the signing secret: check SECRETS_ENCRYPTION_KEY',
      );
      throw new InternalServerErrorException();
    }
  }

  async update(
    applicationId: string,
    id: string,
    dto: UpdateEndpointDto,
  ): Promise<EndpointView> {
    const current = await this.get(applicationId, id);
    const telegram = current.type === EndpointType.TELEGRAM;
    if (telegram && dto.url !== undefined) {
      throw new BadRequestException('url is not used by TELEGRAM endpoints');
    }
    if (!telegram && dto.telegram !== undefined) {
      throw new BadRequestException('telegram is only for TELEGRAM endpoints');
    }
    if (dto.url !== undefined) {
      await this.assertUrlAllowed(dto.url, applicationId, id);
    }

    const data: Prisma.EndpointUpdateInput = {
      url: dto.url,
      telegramBotToken:
        dto.telegram &&
        this.cipher.encrypt(dto.telegram.botToken, applicationId),
      telegramChatId: dto.telegram?.chatId,
      description: dto.description,
      eventTypes: dto.eventTypes && unique(dto.eventTypes),
      rateLimitPerSecond: dto.rateLimitPerSecond,
    };

    if (dto.enabled === true && !current.enabled) {
      // Re-enabling gives the endpoint a clean slate.
      Object.assign(data, {
        enabled: true,
        disabledReason: null,
        disabledAt: null,
        consecutiveFailures: 0,
      });
    } else if (dto.enabled === false && current.enabled) {
      Object.assign(data, {
        enabled: false,
        disabledReason: MANUAL_DISABLE_REASON,
        disabledAt: new Date(),
      });
    }

    // applicationId in the write itself, not just in the read above: if the
    // read were ever dropped, another tenant's row would still match nothing (P2025 -> 404).
    return this.prisma.endpoint.update({
      where: { id, applicationId },
      data,
      select: endpointSelect,
    });
  }

  /**
   * New secret. The old one keeps signing alongside it for 24h, so receivers
   * can deploy the new secret without rejecting webhooks in the meantime.
   *
   * One UPDATE does it all: `previous_secret = secret` reads the current value
   * inside the statement, under the row lock. Two rotations at once therefore
   * queue on the row, and the second one moves the first one's secret into
   * `previous_secret`: every secret handed out is stored. (Reading the secret
   * first and writing it back later let both calls start from the same value,
   * and the later write overwrote the earlier one.)
   *
   * A rotation inside an earlier overlap ends that overlap: only one old
   * secret is kept, valid for 24h from the latest rotation. See docs/api.md.
   *
   * Encryption (ADR 0011) keeps it one statement: `previous_secret = secret`
   * copies the stored (encrypted) value, which still decrypts there because it
   * is bound to the application, not to the column. The new secret is encrypted
   * before the statement, and returned as generated, not read back.
   */
  async rotateSecret(applicationId: string, id: string) {
    const now = new Date();
    const expiresAt = new Date(now.getTime() + SECRET_ROTATION_OVERLAP_MS);
    const secret = generateEndpointSecret();
    const rows = await this.prisma.$queryRaw<
      { previous_secret_expires_at: Date }[]
    >`
      UPDATE endpoints
      SET previous_secret = secret,
          previous_secret_expires_at = ${expiresAt},
          secret = ${this.cipher.encrypt(secret, applicationId)},
          updated_at = ${now}
      WHERE id = ${id} AND application_id = ${applicationId}
      RETURNING previous_secret_expires_at`;
    // No row: not found, or not ours (same answer, so nobody learns the ID exists).
    if (rows.length === 0) throw new NotFoundException('Endpoint not found');
    return {
      secret,
      previousSecretValidUntil: rows[0].previous_secret_expires_at,
    };
  }

  /** This endpoint's deliveries, newest first. `?status=FAILED` is its dead-letter queue. */
  async listDeliveries(
    applicationId: string,
    id: string,
    query: ListDeliveriesQueryDto,
  ) {
    await this.get(applicationId, id);
    const rows = await this.prisma.delivery.findMany({
      select: deliverySelect,
      ...pageArgs(query, { endpointId: id, status: query.status }),
    });
    const page = toPage(rows, query.limit);
    const latestIds = await this.latestDeliveryIds(
      applicationId,
      id,
      page.data.map((delivery) => delivery.eventId),
    );
    return {
      ...page,
      data: page.data.map(({ event, ...delivery }) => ({
        ...delivery,
        eventType: event.eventType,
        hasNewerDelivery: !latestIds.has(delivery.id),
      })),
    };
  }

  /**
   * The ids of the latest delivery of each of these events to this endpoint,
   * "latest" by (createdAt, id), as in the replay of failed deliveries and in
   * the page's own order. Read apart from the page, because its status filter
   * and cursor can hide a later delivery. One query for the whole page, using
   * the index on deliveries.event_id.
   */
  private async latestDeliveryIds(
    applicationId: string,
    endpointId: string,
    eventIds: string[],
  ): Promise<Set<string>> {
    const deliveries = await this.prisma.delivery.findMany({
      select: { id: true, eventId: true },
      where: {
        eventId: { in: eventIds },
        endpointId,
        endpoint: { applicationId },
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    // Oldest first, so the last one of each event wins.
    const latest = new Map(deliveries.map((d) => [d.eventId, d.id]));
    return new Set(latest.values());
  }

  private async assertUrlAllowed(
    url: string,
    applicationId: string,
    endpointId?: string,
  ): Promise<void> {
    try {
      await this.urlPolicy.assertAllowed(url);
    } catch (error) {
      if (error instanceof BlockedUrlError) {
        // The caller is told that the address is private, not which one it is
        // (see BLOCKED_ADDRESS_MESSAGE); the operator's log has it.
        if (error.address) {
          this.logger.warn(
            {
              applicationId,
              endpointId,
              host: new URL(url).hostname,
              blockedAddress: error.address,
            },
            'endpoint URL refused: its host resolves to a private address',
          );
        }
        throw new BadRequestException(error.message);
      }
      throw error;
    }
  }

  /**
   * Deletes the endpoint and its deliveries.
   *
   * The history goes first, in batches (see delete-history.ts). The endpoint is
   * not disabled for that: deleting is far faster than events come in, so the
   * batches run out anyway, and a delete that fails part of the way leaves an
   * endpoint that still works, to be deleted again.
   *
   * Then one transaction deletes what is left, the deliveries first and the
   * endpoint after. A worker recording a failed delivery locks the delivery row
   * and then the endpoint row (the failure count). A plain endpoint delete
   * takes them the other way round (the endpoint row, then its delivery rows in
   * the cascade), and two transactions that take the same locks in opposite
   * orders deadlock. In the worker's order, the delete just waits behind a
   * worker that is recording, holding nothing the worker needs.
   *
   * A delivery inserted after the first statement of that transaction is still
   * removed, by the endpoint's cascade. The deadlock window is then only a
   * delivery created and recorded within the few milliseconds between its two
   * statements; if it happens, PrismaExceptionFilter answers 503 and the caller
   * asks again. `batchSize` is a parameter for tests.
   */
  async remove(
    applicationId: string,
    id: string,
    batchSize: number = DELETE_BATCH_SIZE,
  ): Promise<void> {
    // Not ours: 404 before a single row is deleted.
    await this.get(applicationId, id);
    await deleteDeliveries(this.prisma, batchSize, applicationId, id);
    // If another delete has finished meanwhile, this finds nothing to delete:
    // P2025, a 404 too.
    await this.prisma.$transaction([
      this.prisma.delivery.deleteMany({
        where: { endpointId: id, endpoint: { applicationId } },
      }),
      this.prisma.endpoint.delete({ where: { id, applicationId } }),
    ]);
  }
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}
