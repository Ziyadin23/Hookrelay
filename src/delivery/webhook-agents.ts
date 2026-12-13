import { Agent } from 'undici';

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

/** The connection pool for customers' endpoints, created once per worker. */
export function createWebhookAgent(): Agent {
  return new Agent(AGENT_OPTIONS);
}

/** The connection pool for Telegram, created once per worker. */
export function createTelegramAgent(): Agent {
  return new Agent(AGENT_OPTIONS);
}
