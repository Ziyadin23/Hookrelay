import { endpointDisabledMessage } from './endpoint-disabled-event.js';
import type { EnvelopeSource } from './envelope.js';

/** Telegram rejects messages longer than this. */
export const TELEGRAM_MAX_MESSAGE_LENGTH = 4096;
const TRUNCATED = '\n… (truncated)';

/**
 * A readable chat message for an event. Plain text (no parse_mode) on purpose:
 * Markdown/HTML modes reject messages containing unescaped special characters,
 * and payloads are arbitrary JSON.
 */
export function formatTelegramMessage(event: EnvelopeSource): string {
  const text =
    endpointDisabledMessage(event) ??
    [
      `🔔 ${event.eventType}`,
      `id: ${event.id}`,
      `at: ${event.createdAt.toISOString()}`,
      '',
      JSON.stringify(event.payload, null, 2),
    ].join('\n');
  if (text.length <= TELEGRAM_MAX_MESSAGE_LENGTH) return text;
  let cut = text.slice(0, TELEGRAM_MAX_MESSAGE_LENGTH - TRUNCATED.length);
  // slice() counts UTF-16 units, so it can cut an emoji in half. A lone
  // surrogate isn't valid text and Telegram rejects the whole message.
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
  return cut + TRUNCATED;
}

/** The Bot API sendMessage call for one event. */
export function telegramSendMessage(
  apiBaseUrl: string,
  botToken: string,
  chatId: string,
  event: EnvelopeSource,
): { url: string; body: string } {
  return {
    url: `${apiBaseUrl.replace(/\/$/, '')}/bot${botToken}/sendMessage`,
    body: JSON.stringify({
      chat_id: chatId,
      text: formatTelegramMessage(event),
      disable_web_page_preview: true,
    }),
  };
}

/**
 * How long Telegram asks us to wait: its 429 says it in the body, as
 * parameters.retry_after, in whole seconds. Undefined if it isn't there or the
 * body can't be read: we only keep the first 1 KB of a response, and JSON that
 * was cut off doesn't parse.
 */
export function telegramRetryAfterMs(
  responseBody: string | null,
): number | undefined {
  let body: { parameters?: { retry_after?: unknown } | null } | null;
  try {
    body = JSON.parse(responseBody ?? '') as typeof body;
  } catch {
    return undefined;
  }
  const seconds = body?.parameters?.retry_after;
  return typeof seconds === 'number' &&
    Number.isInteger(seconds) &&
    seconds >= 0
    ? seconds * 1000
    : undefined;
}
