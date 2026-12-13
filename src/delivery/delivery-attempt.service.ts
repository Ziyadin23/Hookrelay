import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Dispatcher } from 'undici';
import { isUniqueViolation } from '../common/prisma-errors.js';
import { EnvironmentVariables } from '../config/env.validation.js';
import { Prisma } from '../generated/prisma/client.js';
import {
  AttemptOutcome,
  DeliveryStatus,
  EndpointType,
} from '../generated/prisma/enums.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { DeliveryQueue } from '../queue/delivery-queue.js';
import { TokenBucket } from '../rate-limit/token-bucket.js';
import {
  BlockedUrlError,
  UnresolvableHostError,
  UrlPolicy,
} from '../security/url-policy.js';
import { webhookHeaders } from '../signing/signature.js';
import { classify } from './classify.js';
import { buildRequestBody } from './envelope.js';
import { SendResult, sendWebhook } from './http-sender.js';
import { nextRetryDelayMs, parseRetrySchedule } from './retry-policy.js';
import { telegramSendMessage } from './telegram.js';
import { TELEGRAM_AGENT, WEBHOOK_AGENT } from './webhook-agents.js';

export const USER_AGENT =
  'Hookrelay/0.1 (+https://github.com/Ziyadin23/Hookrelay)';

/** What happened to one job. Returned (and logged) rather than thrown. */
export type AttemptResult =
  | 'succeeded'
  /** Failed but will be tried again: the next attempt is scheduled. */
  | 'retrying'
  /** Dead-lettered: permanent error or out of attempts. */
  | 'failed'
  /** Delivery gone (e.g. its endpoint was deleted). */
  | 'not-found'
  /** The job is out of date: this attempt already ran, or the delivery is finished. */
  | 'stale'
  /** Another run recorded this attempt first (duplicate job after a crash). */
  | 'duplicate'
  /** Endpoint is disabled: dead-lettered without sending. */
  | 'skipped';

/**
 * The endpoint is over its rate limit. Not a failure and not an attempt: a
 * token was reserved for this job, and the processor puts the job back in the
 * queue to run (and send) after `retryInMs`.
 */
export class RateLimitedError extends Error {
  constructor(readonly retryInMs: number) {
    super(`Rate limited, retry in ${retryInMs}ms`);
  }
}

/** Thrown inside the transaction to roll it back when another run got there first. */
class AlreadyRecordedError extends Error {}

type DeliveryWithRelations = Prisma.DeliveryGetPayload<{
  include: { event: true; endpoint: true };
}>;

interface Decision {
  status: DeliveryStatus;
  /** Set when another attempt is scheduled. */
  retryInMs: number | null;
}

/**
 * Makes ONE delivery attempt. Safe to run twice for the same attempt:
 *
 * 1. Postgres says whether this attempt is still due. If not, do nothing.
 * 2. Send the signed request. (A crash after this line means the job reruns and
 *    sends again: that is at-least-once delivery, and why receivers dedupe on
 *    webhook-id.)
 * 3. Record the attempt and move the delivery forward in ONE transaction. The
 *    (deliveryId, attemptNumber) unique constraint and the attemptCount check
 *    guarantee the attempt is recorded once, however many runs reach this point.
 * 4. Only after the commit, enqueue the next attempt if there is one. If that
 *    enqueue is lost, the reconciler finds the overdue PENDING delivery.
 */
@Injectable()
export class DeliveryAttemptService {
  private readonly logger = new Logger(DeliveryAttemptService.name);
  private readonly timeoutMs: number;
  private readonly retrySchedule: number[];
  private readonly disableThreshold: number;
  private readonly telegramApiUrl: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: DeliveryQueue,
    private readonly rateLimiter: TokenBucket,
    private readonly urlPolicy: UrlPolicy,
    @Inject(WEBHOOK_AGENT) private readonly webhookAgent: Dispatcher,
    @Inject(TELEGRAM_AGENT) private readonly telegramAgent: Dispatcher,
    config: ConfigService<EnvironmentVariables, true>,
  ) {
    this.timeoutMs = config.get('DELIVERY_TIMEOUT_MS', { infer: true });
    this.retrySchedule = parseRetrySchedule(
      config.get('RETRY_SCHEDULE', { infer: true }),
    );
    this.disableThreshold = config.get('ENDPOINT_DISABLE_THRESHOLD', {
      infer: true,
    });
    this.telegramApiUrl = config.get('TELEGRAM_API_URL', { infer: true });
  }

  async attempt(
    deliveryId: string,
    attemptNumber: number,
    { rateLimitReserved = false }: { rateLimitReserved?: boolean } = {},
  ): Promise<AttemptResult> {
    const delivery = await this.prisma.delivery.findUnique({
      where: { id: deliveryId },
      include: { event: true, endpoint: true },
    });
    if (!delivery) return 'not-found';
    if (
      delivery.status !== DeliveryStatus.PENDING ||
      delivery.attemptCount !== attemptNumber - 1
    ) {
      return 'stale';
    }
    if (!delivery.endpoint.enabled) {
      await this.deadLetterWithoutAttempt(deliveryId, 'Endpoint disabled');
      return 'skipped';
    }

    const { rateLimitPerSecond } = delivery.endpoint;
    if (rateLimitPerSecond && !rateLimitReserved) {
      const waitMs = await this.rateLimiter.take(
        delivery.endpointId,
        rateLimitPerSecond,
      );
      if (waitMs > 0) throw new RateLimitedError(waitMs);
    }

    const { result, blocked } = await this.send(delivery);
    // A URL blocked by the SSRF guard won't become allowed by retrying.
    const outcome = blocked
      ? AttemptOutcome.PERMANENT_FAILURE
      : classify(result);
    const recorded = await this.record(
      delivery,
      attemptNumber,
      result,
      outcome,
    );
    this.logger.log(
      {
        deliveryId,
        eventId: delivery.eventId,
        endpointId: delivery.endpointId,
        attempt: attemptNumber,
        statusCode: result.statusCode,
        outcome,
        responseTimeMs: result.responseTimeMs,
        result: recorded,
        ...(result.error ? { error: result.error } : {}),
      },
      'delivery attempt',
    );
    return recorded;
  }

  /**
   * `blocked` is set from the kind of error the URL policy threw, not from the
   * recorded error text, so rewording a message can't change the outcome.
   */
  private async send(
    delivery: DeliveryWithRelations,
  ): Promise<{ result: SendResult; blocked: boolean }> {
    const { event, endpoint } = delivery;
    if (endpoint.type === EndpointType.TELEGRAM) {
      // Same pipeline (retries, dead-letter, attempt log); different request.
      // No signature: Telegram authenticates us by the bot token in the URL.
      const { url, body } = telegramSendMessage(
        this.telegramApiUrl,
        endpoint.telegramBotToken ?? '',
        endpoint.telegramChatId ?? '',
        event,
      );
      const result = await sendWebhook({
        url,
        body,
        timeoutMs: this.timeoutMs,
        headers: { 'content-type': 'application/json' },
        dispatcher: this.telegramAgent,
      });
      return { result, blocked: false };
    }

    const url = endpoint.url ?? '';
    try {
      await this.urlPolicy.assertAllowed(url);
    } catch (error) {
      if (!(error instanceof BlockedUrlError)) throw error;
      // DNS trouble is a network error like any other: retryable. Still not
      // sent, since fetch would resolve again and might get a private address.
      if (error instanceof UnresolvableHostError) {
        return {
          result: {
            statusCode: null,
            responseTimeMs: 0,
            responseBody: null,
            error: error.message,
          },
          blocked: false,
        };
      }
      return {
        result: {
          statusCode: null,
          responseTimeMs: 0,
          responseBody: null,
          error: `Blocked: ${error.message}`,
        },
        blocked: true,
      };
    }

    const body = buildRequestBody(event);
    const result = await sendWebhook({
      url,
      body,
      timeoutMs: this.timeoutMs,
      headers: {
        'content-type': 'application/json',
        'user-agent': USER_AGENT,
        ...webhookHeaders(signingSecrets(endpoint), event.id, body),
      },
      dispatcher: this.webhookAgent,
    });
    return { result, blocked: false };
  }

  private decide(outcome: AttemptOutcome, attemptNumber: number): Decision {
    if (outcome === AttemptOutcome.SUCCESS) {
      return { status: DeliveryStatus.SUCCEEDED, retryInMs: null };
    }
    if (outcome === AttemptOutcome.RETRYABLE_FAILURE) {
      const retryInMs = nextRetryDelayMs(attemptNumber, this.retrySchedule);
      if (retryInMs !== null) {
        return { status: DeliveryStatus.PENDING, retryInMs };
      }
    }
    // Permanent failure, or retryable but out of attempts: dead-letter.
    return { status: DeliveryStatus.FAILED, retryInMs: null };
  }

  private async record(
    delivery: DeliveryWithRelations,
    attemptNumber: number,
    result: SendResult,
    outcome: AttemptOutcome,
  ): Promise<AttemptResult> {
    const { status, retryInMs } = this.decide(outcome, attemptNumber);
    const now = new Date();
    const finished = status !== DeliveryStatus.PENDING;
    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.deliveryAttempt.create({
          data: {
            deliveryId: delivery.id,
            attemptNumber,
            outcome,
            statusCode: result.statusCode,
            responseTimeMs: result.responseTimeMs,
            responseBody: result.responseBody,
            error: result.error,
          },
        });
        const { count } = await tx.delivery.updateMany({
          where: {
            id: delivery.id,
            status: DeliveryStatus.PENDING,
            attemptCount: attemptNumber - 1, // optimistic lock
          },
          data: {
            attemptCount: attemptNumber,
            status,
            lastError:
              status === DeliveryStatus.SUCCEEDED
                ? null
                : describeFailure(result),
            nextAttemptAt:
              retryInMs === null ? null : new Date(now.getTime() + retryInMs),
            completedAt: finished ? now : null,
          },
        });
        if (count === 0) throw new AlreadyRecordedError();

        if (status === DeliveryStatus.SUCCEEDED) {
          // Only write when there is a streak to reset. An unconditional UPDATE
          // made every successful delivery to an endpoint queue for the same
          // row lock (a "hot row"); the load test showed workers mostly waiting.
          // With the condition, the common case matches no row and locks nothing.
          await tx.endpoint.updateMany({
            where: { id: delivery.endpointId, consecutiveFailures: { gt: 0 } },
            data: { consecutiveFailures: 0 },
          });
        } else if (status === DeliveryStatus.FAILED) {
          await this.countFailure(tx, delivery.endpointId, now);
        }
      });
    } catch (error) {
      if (error instanceof AlreadyRecordedError || isUniqueViolation(error)) {
        return 'duplicate';
      }
      throw error; // our own failure (e.g. DB down): let BullMQ retry the job
    }

    if (retryInMs !== null) {
      // After commit. If this is lost, the reconciler picks the delivery up.
      await this.queue.enqueue([
        {
          deliveryId: delivery.id,
          attemptNumber: attemptNumber + 1,
          delayMs: retryInMs,
        },
      ]);
      return 'retrying';
    }
    return status === DeliveryStatus.SUCCEEDED ? 'succeeded' : 'failed';
  }

  /**
   * A delivery was dead-lettered: bump the endpoint's failure streak and
   * disable it once the streak reaches the threshold. The increment is atomic
   * in SQL, so concurrent workers can't lose a count.
   */
  private async countFailure(
    tx: Prisma.TransactionClient,
    endpointId: string,
    now: Date,
  ): Promise<void> {
    const { consecutiveFailures } = await tx.endpoint.update({
      where: { id: endpointId },
      data: { consecutiveFailures: { increment: 1 } },
      select: { consecutiveFailures: true },
    });
    if (consecutiveFailures >= this.disableThreshold) {
      const { count } = await tx.endpoint.updateMany({
        where: { id: endpointId, enabled: true },
        data: {
          enabled: false,
          disabledAt: now,
          disabledReason: `Auto-disabled after ${consecutiveFailures} consecutive failed deliveries`,
        },
      });
      if (count > 0) {
        this.logger.warn(
          { endpointId, consecutiveFailures },
          'endpoint auto-disabled',
        );
      }
    }
  }

  private async deadLetterWithoutAttempt(
    deliveryId: string,
    reason: string,
  ): Promise<void> {
    await this.prisma.delivery.updateMany({
      where: { id: deliveryId, status: DeliveryStatus.PENDING },
      data: {
        status: DeliveryStatus.FAILED,
        lastError: reason,
        nextAttemptAt: null,
        completedAt: new Date(),
      },
    });
  }
}

/** The current secret, plus the previous one while a rotation's overlap lasts. */
function signingSecrets(endpoint: {
  secret: string;
  previousSecret: string | null;
  previousSecretExpiresAt: Date | null;
}): string[] {
  const overlap =
    endpoint.previousSecret &&
    endpoint.previousSecretExpiresAt &&
    endpoint.previousSecretExpiresAt > new Date();
  return overlap
    ? [endpoint.secret, endpoint.previousSecret as string]
    : [endpoint.secret];
}

function describeFailure(result: SendResult): string {
  return result.error ?? `HTTP ${result.statusCode}`;
}
