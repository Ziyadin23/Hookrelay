import { Inject, Module, OnApplicationShutdown } from '@nestjs/common';
import type { Dispatcher } from 'undici';
import { QueueModule } from '../queue/queue.module.js';
import { EndpointConcurrencyLimiter } from '../rate-limit/endpoint-concurrency-limiter.js';
import { TokenBucket } from '../rate-limit/token-bucket.js';
import { DNS_RESOLVER, type Resolver } from '../security/dns-resolver.js';
import { UrlPolicy } from '../security/url-policy.js';
import { DeliveryAttemptService } from './delivery-attempt.service.js';
import { DeliveryProcessor } from './delivery.processor.js';
import { MaintenanceProcessor } from './maintenance.processor.js';
import { Reconciler } from './reconciler.js';
import { RetentionProcessor } from './retention.processor.js';
import { RetentionService } from './retention.js';
import {
  createTelegramAgent,
  createWebhookAgent,
  TELEGRAM_AGENT,
  WEBHOOK_AGENT,
} from './webhook-agents.js';
import {
  DEFAULT_HEARTBEAT_OPTIONS,
  HEARTBEAT_OPTIONS,
  WorkerHealth,
} from './worker-health.js';

/** Everything that consumes queues. Imported only by the worker process. */
@Module({
  imports: [QueueModule.forRoot('consumer')],
  providers: [
    DeliveryAttemptService,
    DeliveryProcessor,
    TokenBucket,
    EndpointConcurrencyLimiter,
    Reconciler,
    RetentionService,
    MaintenanceProcessor,
    RetentionProcessor,
    WorkerHealth,
    { provide: HEARTBEAT_OPTIONS, useValue: DEFAULT_HEARTBEAT_OPTIONS },
    {
      provide: WEBHOOK_AGENT,
      inject: [UrlPolicy, DNS_RESOLVER],
      useFactory: (urlPolicy: UrlPolicy, resolve: Resolver) =>
        createWebhookAgent(urlPolicy.allowPrivate, resolve),
    },
    { provide: TELEGRAM_AGENT, useFactory: createTelegramAgent },
  ],
  exports: [DeliveryAttemptService, Reconciler],
})
export class DeliveryWorkerModule implements OnApplicationShutdown {
  constructor(
    @Inject(WEBHOOK_AGENT) private readonly webhookAgent: Dispatcher,
    @Inject(TELEGRAM_AGENT) private readonly telegramAgent: Dispatcher,
  ) {}

  /**
   * Closes the agents once the BullMQ workers have finished their in-flight
   * jobs (they do that in onModuleDestroy, an earlier phase). Closing sooner
   * would make a send that is about to start fail with "client closed"; closing
   * now only waits for requests still in flight, and there are none.
   */
  async onApplicationShutdown(): Promise<void> {
    await Promise.all([this.webhookAgent.close(), this.telegramAgent.close()]);
  }
}
