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
  const text = [
    `🔔 ${event.eventType}`,
    `id: ${event.id}`,
    `at: ${event.createdAt.toISOString()}`,
    '',
    JSON.stringify(event.payload, null, 2),
  ].join('\n');
  return text.length <= TELEGRAM_MAX_MESSAGE_LENGTH
    ? text
    : text.slice(0, TELEGRAM_MAX_MESSAGE_LENGTH - TRUNCATED.length) + TRUNCATED;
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
