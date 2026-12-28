import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Dispatcher } from 'undici';
import {
  isForeignKeyViolation,
  isUniqueViolation,
} from '../common/prisma-errors.js';
import { SecretDecryptionError } from '../crypto/secret-box.js';
import { SecretCipher } from '../crypto/secret-cipher.js';
import { EnvironmentVariables } from '../config/env.validation.js';
import { Prisma } from '../generated/prisma/client.js';
import {
  AttemptOutcome,
  DeliveryStatus,
  EndpointType,
} from '../generated/prisma/enums.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { DeliveryQueue } from '../queue/delivery-queue.js';
import { RateLimitReservation } from '../queue/queue.constants.js';
import { EndpointConcurrencyLimiter } from '../rate-limit/endpoint-concurrency-limiter.js';
import { TokenBucket } from '../rate-limit/token-bucket.js';
import { BlockedUrlError, UrlPolicy } from '../security/url-policy.js';
import { webhookHeaders } from '../signing/signature.js';
import { classify } from './classify.js';
import {
  disabledEndpointSelect,
  storeEndpointDisabledEvent,
} from './endpoint-disabled-event.js';
import { buildRequestBody } from './envelope.js';
import { blockedResult, SendResult, sendWebhook } from './http-sender.js';
import { addRetryAfter } from './retry-after.js';
import {
  busyRetryDelayMs,
  nextRetryDelayMs,
  parseRetrySchedule,
} from './retry-policy.js';
import { telegramRetryAfterMs, telegramSendMessage } from './telegram.js';
import { TELEGRAM_AGENT, WEBHOOK_AGENT } from './webhook-agents.js';

/** The foreign key from an attempt to its delivery (violated if the delivery is gone). */
const ATTEMPT_DELIVERY_FKEY = 'delivery_attempts_delivery_id_fkey';

export const USER_AGENT =
  'Hookrelay/0.1 (+https://github.com/Ziyadin23/Hookrelay)';

/**
 * How far past the delivery timeout the lease on an endpoint's slot runs. A send
 * ends by the timeout, so the lease only has to outlast it, but the timeout is
 * measured from when the request starts, not from when the slot was taken, and
 * a busy event loop can fire a timer late. If the lease ended while its send was
 * still running, the slot would be given to another job and the endpoint would
 * briefly have more attempts in flight than the limit.
 *
 * It is also the longest a slot can be lost when a worker dies mid-send, so it
 * is kept to a few seconds.
 */
export const LEASE_MARGIN_MS = 5_000;

/**
 * How long one statement behind disableEndpoint's savepoint may run before
 * Postgres cancels it. There are five, each normally a few milliseconds, so at
 * worst 1.5 s of the transaction's 5 s. Short on purpose: dead letters of one
 * endpoint wait for each other, and each of them tries the disabling again.
 */
const DISABLE_STATEMENT_TIMEOUT_MS = 300;

/** What an endpoint's owner reads after their receiver said 410 Gone. */
const GONE_REASON =
  'Auto-disabled: the receiver answered 410 Gone (it no longer wants these webhooks)';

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
 * The endpoint is over its rate limit, or this job holds a slot in it that has
 * not come yet. Not a failure and not an attempt: the processor puts the job
 * back in the queue, with its `reservation`, to run again after `retryInMs`,
 * when the slot comes.
 */
export class RateLimitedError extends Error {
  constructor(
    readonly retryInMs: number,
    readonly reservation: RateLimitReservation,
  ) {
    super(`Rate limited, retry in ${retryInMs}ms`);
  }
}

/**
 * The endpoint already has ENDPOINT_MAX_CONCURRENCY attempts in flight. Not a
 * failure and not an attempt: nothing was sent, and no rate-limit token was
 * taken for this. The processor puts the job back in the queue to look again
 * after `retryInMs`.
 */
export class EndpointBusyError extends Error {
  constructor(readonly retryInMs: number) {
    super(`Endpoint busy, retry in ${retryInMs}ms`);
  }
}

/**
 * The request went out, but Postgres refused the record of it (a deadlock
 * victim, a pool timeout, a database that has stopped taking writes). Not a
 * failed attempt: how the receiver answered is simply unknown.
 *
 * The processor must not let this fail the job. BullMQ would run the job again
 * at once, and a run starts by sending: five tries are five sends, and when the
 * last one fails the job is removed and the reconciler adds it back, which
 * starts the five over, without end. So the processor puts the job back in the
 * queue to wait, like the two errors above (but for longer each time).
 */
export class RecordFailedError extends Error {
  constructor(cause: unknown) {
    super('The attempt was sent but could not be recorded', { cause });
  }
}

/**
 * A secret this attempt needs (a signing secret or the bot token) can't be
 * decrypted: our configuration or our data is wrong, not the receiver. Nothing
 * was sent and no attempt was used. The processor puts the job back to wait.
 */
export class UnreadableSecretError extends Error {
  constructor(
    readonly applicationId: string,
    readonly endpointId: string,
  ) {
    super('The endpoint secret cannot be decrypted');
  }
}

/** Thrown inside the transaction to roll it back when another run got there first. */
class AlreadyRecordedError extends Error {}

type DeliveryWithRelations = Prisma.DeliveryGetPayload<{
  include: { event: true; endpoint: true };
}>;

/**
 * What a send needs from the endpoint, decrypted. One part is used: the bot
 * token by a Telegram endpoint, the signing secrets by an HTTP one.
 */
interface Credentials {
  botToken: string;
  /** The current secret, and the previous one while its overlap lasts. */
  signingSecrets: string[];
}

interface Decision {
  status: DeliveryStatus;
  /** Set when another attempt is scheduled. */
  retryInMs: number | null;
}

/**
 * Makes ONE delivery attempt. Safe to run twice for the same attempt:
 *
 * 1. Postgres says whether this attempt is still due. If not, do nothing.
 *    Then decrypt what the send needs (see `decryptCredentials`): if that fails,
 *    UnreadableSecretError, with nothing sent and nothing taken.
 * 2. Take the endpoint's limits (see `sendWithinLimits`): a slot, so that no
 *    more than ENDPOINT_MAX_CONCURRENCY attempts to one endpoint are in flight
 *    at once, and a rate-limit token if the endpoint has a rate limit. If
 *    either must wait, nothing is sent and no attempt is used: the job is put
 *    back in the queue to run later (EndpointBusyError, RateLimitedError). Each
 *    run reads the delivery and its endpoint again, so a job that waited
 *    notices, when it wakes, a limit that changed or an endpoint that was
 *    disabled in the meantime.
 * 3. Send the signed request. (A crash after this line means the job reruns and
 *    sends again: that is at-least-once delivery, and why receivers dedupe on
 *    webhook-id.) The slot is given back as soon as the send is over.
 * 4. Record the attempt and move the delivery forward in ONE transaction, which
 *    also disables an endpoint that has failed too often or said 410 Gone, and
 *    stores the event about that (see disableEndpoint). The
 *    (deliveryId, attemptNumber) unique constraint and the attemptCount check
 *    guarantee the attempt is recorded once, however many runs reach this point.
 *    If Postgres refuses the transaction, the request is already out and the
 *    delivery is unchanged: RecordFailedError tells the processor to put the job
 *    back in the queue to wait and send again, instead of failing it.
 * 5. Only after the commit, enqueue the next attempt if there is one, and the
 *    deliveries of the event about a disabled endpoint. If an enqueue is lost,
 *    the reconciler finds the overdue PENDING delivery.
 */
@Injectable()
export class DeliveryAttemptService {
  private readonly logger = new Logger(DeliveryAttemptService.name);
  private readonly timeoutMs: number;
  private readonly maxConcurrency: number;
  private readonly retrySchedule: number[];
  private readonly disableThreshold: number;
  private readonly telegramApiUrl: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: DeliveryQueue,
    private readonly rateLimiter: TokenBucket,
    private readonly concurrency: EndpointConcurrencyLimiter,
    private readonly urlPolicy: UrlPolicy,
    private readonly cipher: SecretCipher,
    @Inject(WEBHOOK_AGENT) private readonly webhookAgent: Dispatcher,
    @Inject(TELEGRAM_AGENT) private readonly telegramAgent: Dispatcher,
    config: ConfigService<EnvironmentVariables, true>,
  ) {
    this.timeoutMs = config.get('DELIVERY_TIMEOUT_MS', { infer: true });
    this.maxConcurrency = config.get('ENDPOINT_MAX_CONCURRENCY', {
      infer: true,
    });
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
    {
      rateLimitReservation,
    }: { rateLimitReservation?: RateLimitReservation } = {},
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

    // Before any limit is taken: a send that can't happen must not use up a
    // concurrency slot or a rate-limit token.
    const credentials = this.decryptCredentials(delivery.endpoint);
    const result = await this.sendWithinLimits(
      delivery,
      credentials,
      attemptNumber,
      rateLimitReservation,
    );
    // A URL blocked by the SSRF guard won't become allowed by retrying.
    const outcome = result.blocked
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
        // Why a retry may come later than the schedule says.
        ...(result.retryAfterMs === undefined
          ? {}
          : { retryAfterMs: result.retryAfterMs }),
        // Server-side only: what the tenant is not told (see BLOCKED_ADDRESS_MESSAGE).
        ...(result.blockedAddress
          ? { blockedAddress: result.blockedAddress }
          : {}),
      },
      'delivery attempt',
    );
    return recorded;
  }

  /**
   * Takes the endpoint's slot and rate-limit token, sends, and gives the slot
   * back. Throws EndpointBusyError or RateLimitedError, before anything is sent,
   * when the job has to wait; the processor puts it back in the queue.
   *
   * The order is what keeps a job that is put back from wasting or doubling a
   * rate-limit token, or leaking a slot:
   *
   * 1. The slot comes first. If the endpoint is full, nothing has been spent:
   *    no token was taken, so putting the job back costs the rate limiter
   *    nothing, however many times it comes back. (With the token first, a
   *    job would spend one on a send that doesn't happen, and the moment the
   *    token was reserved for would pass while the job waits for a slot.)
   * 2. Then the token. If the bucket says wait, the job RESERVES the next slot
   *    in line (the bucket goes into debt for it) and sleeps until then, once:
   *    nothing wakes it in between, so a backlog costs nothing while it waits.
   *    It must not hold the endpoint's slot meanwhile, so the `finally` gives it
   *    back before the error reaches the processor. When the job wakes it asks
   *    for a slot again.
   * 3. A job that wakes from a rate-limit wait holds its reservation: it takes
   *    a slot but no second token. A job put back for a full endpoint keeps the
   *    reservation it came with, so it never takes a second token either.
   * 4. A reservation only counts under the rate it was made at, because the
   *    slots were spaced 1/rate apart and the debt is in that rate's bucket. So
   *    it is looked at first, before anything is asked for:
   *    - the endpoint's rate is not the one it was made at (lowered, raised, or
   *      removed): it is dropped, and the job takes a token at the current
   *      rate, or none if the endpoint has no limit any more. That is how a
   *      lowered limit reaches a backlog reserved at the old rate: at each
   *      job's slot (issue #90). A raised or removed limit does not hurry a job
   *      that is still asleep, only the deliveries that come after it;
   *    - the slot has not come yet (the job was woken early: clock skew between
   *      workers, a promoted job): it goes back to sleep for the rest, taking
   *      and asking for nothing;
   *    - it has: the job sends, as in 3.
   * 5. The slot is given back as soon as the send is over, before the attempt
   *    is recorded in Postgres, so a slow database doesn't hold up the
   *    endpoint's next attempt.
   *
   * If Redis fails while taking the slot or the token, the error is not caught:
   * the job fails, BullMQ retries it, and the reconciler covers the rest. That
   * is what a failing token bucket has always done here. Failing to give the
   * slot back is different: the send already happened, so it is logged and the
   * lease is left to expire by itself.
   */
  private async sendWithinLimits(
    delivery: DeliveryWithRelations,
    credentials: Credentials,
    attemptNumber: number,
    reservation: RateLimitReservation | undefined,
  ): Promise<SendResult> {
    const { id: deliveryId, endpointId, endpoint } = delivery;
    const rate = endpoint.rateLimitPerSecond; // null: no limit
    const held =
      reservation && reservation.rate === rate ? reservation : undefined;
    const now = Date.now();
    if (held && held.until > now) {
      throw new RateLimitedError(held.until - now, held);
    }

    const lease = await this.concurrency.tryAcquire(
      endpointId,
      this.maxConcurrency,
      this.timeoutMs + LEASE_MARGIN_MS,
    );
    if (lease === null) {
      const retryInMs = busyRetryDelayMs(this.timeoutMs);
      // Debug, not warn: a saturated endpoint with a backlog does this a lot.
      this.logger.debug(
        { deliveryId, endpointId, attempt: attemptNumber, retryInMs },
        'endpoint at its concurrency limit, job put back',
      );
      throw new EndpointBusyError(retryInMs);
    }
    try {
      if (rate && !held) {
        // The bucket is keyed by the rate too: when the limit changes it starts
        // afresh, so the debt of slots reserved at the old rate is neither
        // charged to the new one nor counted twice by jobs that now take again.
        const waitMs = await this.rateLimiter.take(
          `${endpointId}:${rate}`,
          rate,
        );
        if (waitMs > 0) {
          const reserved = { rate, until: Date.now() + waitMs };
          throw new RateLimitedError(waitMs, reserved);
        }
      }
      return await this.send(delivery, credentials);
    } finally {
      await this.releaseSlot(deliveryId, endpointId, lease);
    }
  }

  /** Never throws: an unreleased lease expires by itself (see LEASE_MARGIN_MS). */
  private async releaseSlot(
    deliveryId: string,
    endpointId: string,
    lease: string,
  ): Promise<void> {
    try {
      await this.concurrency.release(endpointId, lease);
    } catch (error) {
      this.logger.warn(
        { deliveryId, endpointId, error: String(error) },
        'could not give back an endpoint slot; its lease will expire by itself',
      );
    }
  }

  /**
   * Only what this send uses is decrypted: a Telegram endpoint signs nothing,
   * and a previous secret counts only during its overlap. A value that can't be
   * read means nothing at all is sent: never a request signed with the stored
   * (encrypted) text, and never one without the signature of the previous
   * secret, which a receiver that has not switched yet would refuse.
   */
  private decryptCredentials(
    endpoint: DeliveryWithRelations['endpoint'],
  ): Credentials {
    const open = (stored: string) =>
      this.cipher.decrypt(stored, endpoint.applicationId);
    try {
      if (endpoint.type === EndpointType.TELEGRAM) {
        const botToken = open(endpoint.telegramBotToken ?? '');
        return { botToken, signingSecrets: [] };
      }
      return {
        botToken: '',
        signingSecrets: signingSecrets(endpoint).map(open),
      };
    } catch (error) {
      if (!(error instanceof SecretDecryptionError)) throw error;
      throw new UnreadableSecretError(endpoint.applicationId, endpoint.id);
    }
  }

  /**
   * `result.blocked` is set from the kind of refusal (the URL policy's error,
   * or the guarded connection's error code), not from the recorded error text,
   * so rewording a message can't change the outcome.
   */
  private async send(
    delivery: DeliveryWithRelations,
    credentials: Credentials,
  ): Promise<SendResult> {
    const { event, endpoint } = delivery;
    if (endpoint.type === EndpointType.TELEGRAM) {
      // Same pipeline (retries, dead-letter, attempt log); different request.
      // No signature: Telegram authenticates us by the bot token in the URL.
      // The URL is the operator's, not an API user's: no SSRF guard.
      const { url, body } = telegramSendMessage(
        this.telegramApiUrl,
        credentials.botToken,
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
      // Telegram says how long to wait in the body of its 429.
      if (result.statusCode !== 429) return result;
      const retryAfterMs =
        telegramRetryAfterMs(result.responseBody) ?? result.retryAfterMs;
      return { ...result, retryAfterMs };
    }

    const url = endpoint.url ?? '';
    try {
      // A host NAME is checked by the webhook agent when its connection
      // resolves it (the one and only resolution: see UrlPolicy). An IP
      // literal never reaches that lookup, so it is judged here.
      this.urlPolicy.assertIpLiteralAllowed(url);
    } catch (error) {
      if (!(error instanceof BlockedUrlError)) throw error;
      return blockedResult(error.message, 0, error.address);
    }

    const body = buildRequestBody(event);
    return sendWebhook({
      url,
      body,
      timeoutMs: this.timeoutMs,
      headers: {
        'content-type': 'application/json',
        'user-agent': USER_AGENT,
        ...webhookHeaders(credentials.signingSecrets, event.id, body),
      },
      dispatcher: this.webhookAgent,
    });
  }

  private decide(
    outcome: AttemptOutcome,
    attemptNumber: number,
    retryAfterMs: number | undefined,
  ): Decision {
    if (outcome === AttemptOutcome.SUCCESS) {
      return { status: DeliveryStatus.SUCCEEDED, retryInMs: null };
    }
    if (outcome === AttemptOutcome.RETRYABLE_FAILURE) {
      // The schedule alone says whether there is another attempt; what the
      // receiver asked only says how much longer to wait for it.
      const ownDelayMs = nextRetryDelayMs(attemptNumber, this.retrySchedule);
      if (ownDelayMs !== null) {
        const retryInMs = addRetryAfter(ownDelayMs, retryAfterMs);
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
    const { status, retryInMs } = this.decide(
      outcome,
      attemptNumber,
      result.retryAfterMs,
    );
    const now = new Date();
    const finished = status !== DeliveryStatus.PENDING;
    // Deliveries of the event about a disabled endpoint, if this disables one.
    let disabledEventDeliveryIds: string[] = [];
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
          // 410 Gone from a customer's own server means "stop sending". Only
          // for HTTP endpoints: a TELEGRAM one has no url (the address is ours).
          const goneUrl =
            result.statusCode === 410 ? delivery.endpoint.url : null;
          disabledEventDeliveryIds = await this.countFailure(
            tx,
            delivery.endpointId,
            now,
            goneUrl,
          );
        }
      });
    } catch (error) {
      if (error instanceof AlreadyRecordedError || isUniqueViolation(error)) {
        return 'duplicate';
      }
      // Its endpoint was deleted (or retention purged its event) while the
      // request was in flight: nothing is left to record into or to send again.
      if (isForeignKeyViolation(error, ATTEMPT_DELIVERY_FKEY)) {
        return 'not-found';
      }
      // The request is already out: failing the job would make BullMQ send it
      // again (see RecordFailedError).
      throw new RecordFailedError(error);
    }

    // After commit, like every enqueue. Empty unless an endpoint was disabled.
    await this.queue.enqueue(
      disabledEventDeliveryIds.map((deliveryId) => ({
        deliveryId,
        attemptNumber: 1,
      })),
    );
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
   * A delivery was dead-lettered: bump the endpoint's failure streak, and
   * disable the endpoint once the streak reaches the threshold, or at once if it
   * answered 410 Gone. Returns the deliveries to queue (see disableEndpoint).
   *
   * The increment is atomic in SQL, so concurrent workers can't lose a count.
   * It also locks the endpoint's row until the commit, so what it returns stays
   * true while we decide: two dead letters of one endpoint are handled one after
   * the other, and only one of them finds it still enabled.
   */
  private async countFailure(
    tx: Prisma.TransactionClient,
    endpointId: string,
    now: Date,
    /** The URL that answered 410 Gone; null after any other failure. */
    goneUrl: string | null,
  ): Promise<string[]> {
    const { consecutiveFailures, enabled, url } = await tx.endpoint.update({
      where: { id: endpointId },
      data: { consecutiveFailures: { increment: 1 } },
      select: { consecutiveFailures: true, enabled: true, url: true },
    });
    // The first reason stays, and the event about it is sent only once.
    if (!enabled) return [];

    // A 410 counts only while the endpoint still has the URL that said so: its
    // owner may have fixed it and enabled it again while this request was in
    // flight.
    if (goneUrl !== null && url === goneUrl) {
      return this.disableEndpoint(tx, endpointId, GONE_REASON, now);
    }
    if (consecutiveFailures >= this.disableThreshold) {
      const reason = `Auto-disabled after ${consecutiveFailures} consecutive failed deliveries`;
      return this.disableEndpoint(tx, endpointId, reason, now);
    }
    return [];
  }

  /**
   * Switches the endpoint off and stores the event about it, returning that
   * event's deliveries.
   *
   * Both happen behind a savepoint (a nested Prisma transaction). If storing the
   * event fails, the two are undone together, and the record of the attempt is
   * still committed: its request is already out, so losing the record would send
   * it again. The endpoint then stays on until its next dead letter. There is
   * never a disabled endpoint without its event.
   *
   * A statement that is slow rather than failing needs a limit of its own, or it
   * would still be running when Prisma gives up on the whole transaction after
   * 5 s, and the record would be lost with it. statement_timeout makes Postgres
   * cancel it, which is an error like any other.
   */
  private async disableEndpoint(
    tx: Prisma.TransactionClient,
    endpointId: string,
    reason: string,
    now: Date,
  ): Promise<string[]> {
    try {
      return await tx.$transaction(async (savepoint) => {
        // SET LOCAL, with the value as a parameter. Rolling back to the
        // savepoint undoes it; otherwise it also holds for what comes after,
        // which is only the COMMIT, and Postgres doesn't time that out.
        await savepoint.$executeRaw`SELECT set_config('statement_timeout', ${String(DISABLE_STATEMENT_TIMEOUT_MS)}, true)`;
        const endpoint = await savepoint.endpoint.update({
          where: { id: endpointId },
          data: { enabled: false, disabledAt: now, disabledReason: reason },
          select: disabledEndpointSelect,
        });
        const deliveryIds = await storeEndpointDisabledEvent(
          savepoint,
          endpoint,
          reason,
          now,
        );
        this.logger.warn({ endpointId, reason }, 'endpoint auto-disabled');
        return deliveryIds;
      });
    } catch (error) {
      this.logger.error(
        { endpointId, reason, error: String(error) },
        'could not disable the endpoint and store the event about it; the next dead letter tries again',
      );
      return [];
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

/**
 * The stored (still encrypted) secrets that sign now: the current one, plus the
 * previous one while a rotation's overlap lasts.
 */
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
