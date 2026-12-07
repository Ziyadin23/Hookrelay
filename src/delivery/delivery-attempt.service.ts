import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { isUniqueViolation } from '../common/prisma-errors.js';
import { EnvironmentVariables } from '../config/env.validation.js';
import { AttemptOutcome, DeliveryStatus } from '../generated/prisma/enums.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { webhookHeaders } from '../signing/signature.js';
import { classify } from './classify.js';
import { buildRequestBody } from './envelope.js';
import { SendResult, sendWebhook } from './http-sender.js';

export const USER_AGENT =
  'Hookrelay/0.1 (+https://github.com/Ziyadin23/Hookrelay)';

/** What happened to one job. Returned (and logged) rather than thrown. */
export type AttemptResult =
  | 'succeeded'
  | 'failed'
  /** Delivery gone (e.g. its endpoint was deleted). */
  | 'not-found'
  /** The job is out of date: this attempt already ran, or the delivery is finished. */
  | 'stale'
  /** Another run recorded this attempt first (duplicate job after a crash). */
  | 'duplicate'
  /** Endpoint is disabled: marked failed without sending. */
  | 'skipped';

/** Thrown inside the transaction to roll it back when another run got there first. */
class AlreadyRecordedError extends Error {}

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
 */
@Injectable()
export class DeliveryAttemptService {
  private readonly logger = new Logger(DeliveryAttemptService.name);
  private readonly timeoutMs: number;

  constructor(
    private readonly prisma: PrismaService,
    config: ConfigService<EnvironmentVariables, true>,
  ) {
    this.timeoutMs = config.get('DELIVERY_TIMEOUT_MS', { infer: true });
  }

  async attempt(
    deliveryId: string,
    attemptNumber: number,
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

    const { event, endpoint } = delivery;
    if (!endpoint.enabled) {
      await this.prisma.delivery.updateMany({
        where: { id: deliveryId, status: DeliveryStatus.PENDING },
        data: {
          status: DeliveryStatus.FAILED,
          lastError: 'Endpoint disabled',
          nextAttemptAt: null,
          completedAt: new Date(),
        },
      });
      return 'skipped';
    }

    const body = buildRequestBody(event);
    const result = await sendWebhook({
      url: endpoint.url,
      body,
      timeoutMs: this.timeoutMs,
      headers: {
        'content-type': 'application/json',
        'user-agent': USER_AGENT,
        ...webhookHeaders(endpoint.secret, event.id, body),
      },
    });

    const outcome = classify(result);
    const recorded = await this.record(
      deliveryId,
      attemptNumber,
      result,
      outcome,
    );
    this.logger.log(
      `delivery=${deliveryId} attempt=${attemptNumber} status=${result.statusCode ?? '-'} ` +
        `outcome=${outcome} ${result.responseTimeMs}ms -> ${recorded}`,
    );
    return recorded;
  }

  private async record(
    deliveryId: string,
    attemptNumber: number,
    result: SendResult,
    outcome: AttemptOutcome,
  ): Promise<AttemptResult> {
    const succeeded = outcome === AttemptOutcome.SUCCESS;
    const now = new Date();
    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.deliveryAttempt.create({
          data: {
            deliveryId,
            attemptNumber,
            outcome,
            statusCode: result.statusCode,
            responseTimeMs: result.responseTimeMs,
            responseBody: result.responseBody,
            error: result.error,
          },
        });
        // Phase 2: every attempt is final. Phase 3 replaces the failure branch
        // with "schedule the next attempt" for retryable outcomes.
        const { count } = await tx.delivery.updateMany({
          where: {
            id: deliveryId,
            status: DeliveryStatus.PENDING,
            attemptCount: attemptNumber - 1, // optimistic lock
          },
          data: {
            attemptCount: attemptNumber,
            status: succeeded
              ? DeliveryStatus.SUCCEEDED
              : DeliveryStatus.FAILED,
            lastError: succeeded ? null : describeFailure(result),
            nextAttemptAt: null,
            completedAt: now,
          },
        });
        if (count === 0) throw new AlreadyRecordedError();
      });
    } catch (error) {
      if (error instanceof AlreadyRecordedError || isUniqueViolation(error)) {
        return 'duplicate';
      }
      throw error; // our own failure (e.g. DB down): let BullMQ retry the job
    }
    return succeeded ? 'succeeded' : 'failed';
  }
}

function describeFailure(result: SendResult): string {
  return result.error ?? `HTTP ${result.statusCode}`;
}
