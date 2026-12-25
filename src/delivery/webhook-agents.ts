import { Agent } from 'undici';
import type { Resolver } from '../security/dns-resolver.js';
import { createGuardedLookup } from '../security/guarded-lookup.js';

/** Injection token: the Agent that sends to customers' endpoints. */
export const WEBHOOK_AGENT = Symbol('WEBHOOK_AGENT');

/** Injection token: the Agent that sends to Telegram. */
export const TELEGRAM_AGENT = Symbol('TELEGRAM_AGENT');

/**
 * HTTP/1.1 only. undici 8 would otherwise negotiate HTTP/2 with receivers that
 * offer it; the Node 22 fetch this replaces never did, and a webhook is a
 * single POST, so multiplexing buys nothing.
 */
const AGENT_OPTIONS = { allowH2: false };

/**
 * The connection pool for customers' endpoints, created once per worker.
 *
 * Unless private addresses are allowed (local development), its sockets resolve
 * host names through the guarded lookup: private addresses are refused, and
 * the connection goes to the very addresses that were checked. Nothing else
 * resolves the name, so DNS rebinding has no second lookup to hijack.
 *
 * With them allowed, the sockets look names up as Node does by default, with
 * `dns.lookup` on libuv's thread pool, where a name server that never answers
 * can delay other lookups (#125). Accepted: this is for local development,
 * which needs `localhost` and /etc/hosts, and for installs that trust whoever
 * creates their endpoints.
 */
export function createWebhookAgent(
  allowPrivate: boolean,
  resolve: Resolver,
): Agent {
  return allowPrivate
    ? new Agent(AGENT_OPTIONS)
    : new Agent({
        ...AGENT_OPTIONS,
        connect: { lookup: createGuardedLookup(resolve) },
      });
}

/**
 * The connection pool for Telegram. TELEGRAM_API_URL is set by the operator,
 * not by an API user, so it is trusted and unguarded (it may legitimately be a
 * self-hosted Bot API server on a private network).
 */
export function createTelegramAgent(): Agent {
  return new Agent(AGENT_OPTIONS);
}
