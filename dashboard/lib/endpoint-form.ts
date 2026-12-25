/**
 * The endpoint form: from what was typed to the API's request body, and from the
 * API's refusal back to the fields. Pure (no React, no Next, no API client), so
 * it is unit-tested with node --test.
 *
 * There are no rules about what is valid here: the API has them, and its answer
 * is what the person reads.
 */

import type { Endpoint } from './types.ts';

/**
 * The form's text inputs. Each is named as the API names the field, so that a
 * message from the API ("url must be a URL address") finds its input.
 */
export const FIELD_NAMES = [
  'url',
  'telegram.botToken',
  'telegram.chatId',
  'description',
  'eventTypes',
  'rateLimitPerSecond',
] as const;

export type FieldName = (typeof FIELD_NAMES)[number];

/** What is in the inputs, as text. */
export type Fields = Record<FieldName, string>;

export const EMPTY_FIELDS: Fields = {
  url: '',
  'telegram.botToken': '',
  'telegram.chatId': '',
  description: '',
  eventTypes: '',
  rateLimitPerSecond: '',
};

/** Pasted with a space or a line break around them, these can't work. */
const TRIMMED: FieldName[] = ['url', 'telegram.botToken', 'telegram.chatId'];

/** The fields of a submitted form; with `was.`, those it was opened with. */
export function readFields(form: FormData, prefix = ''): Fields {
  const fields = { ...EMPTY_FIELDS };
  for (const name of FIELD_NAMES) {
    const value = form.get(prefix + name);
    if (typeof value !== 'string') continue;
    // A browser sends every line break as CRLF.
    const text = value.replaceAll('\r\n', '\n');
    fields[name] = TRIMMED.includes(name) ? text.trim() : text;
  }
  return fields;
}

/** An endpoint as the form shows it. The bot token is never known. */
export function fieldsOf(endpoint: Endpoint): Fields {
  return {
    url: endpoint.url ?? '',
    'telegram.botToken': '',
    'telegram.chatId': endpoint.telegramChatId ?? '',
    description: endpoint.description ?? '',
    eventTypes: endpoint.eventTypes.join(', '),
    rateLimitPerSecond: endpoint.rateLimitPerSecond?.toString() ?? '',
  };
}

/** Commas or spaces between them; nothing means every type. */
function eventTypeList(text: string): string[] {
  return text.split(/[\s,]+/).filter(Boolean);
}

/**
 * The number that was typed, or else the text itself, for the API to refuse.
 * Number('abc') is NaN, which JSON writes as null, and null REMOVES the rate
 * limit. Number('Infinity') does the same.
 */
function numberOrText(text: string): number | string {
  const number = Number(text);
  return Number.isFinite(number) ? number : text;
}

/** The body of POST /v1/endpoints. */
export function createBody(
  type: string,
  fields: Fields,
): Record<string, unknown> {
  const rateLimit = fields.rateLimitPerSecond.trim();
  return {
    type,
    ...(type === 'TELEGRAM'
      ? {
          telegram: {
            botToken: fields['telegram.botToken'],
            chatId: fields['telegram.chatId'],
          },
        }
      : { url: fields.url }),
    ...(fields.description ? { description: fields.description } : {}),
    eventTypes: eventTypeList(fields.eventTypes),
    ...(rateLimit ? { rateLimitPerSecond: numberOrText(rateLimit) } : {}),
  };
}

/**
 * The body of PATCH /v1/endpoints/:id: only what was changed. Sending the rest
 * would check an unchanged URL again, which fails when its host has a DNS
 * problem, and would undo what somebody else changed in the meantime.
 */
export function updateBody(
  fields: Fields,
  was: Fields,
): Record<string, unknown> {
  const changed = (name: FieldName) => fields[name] !== was[name];
  const body: Record<string, unknown> = {};

  if (changed('url')) body.url = fields.url;
  // The API takes the two together. No token and the same chat ID means "keep
  // both". A changed chat ID goes with the empty token, so that the API says the
  // token is needed: left out, the change would be dropped without a word.
  if (fields['telegram.botToken'] || changed('telegram.chatId')) {
    body.telegram = {
      botToken: fields['telegram.botToken'],
      chatId: fields['telegram.chatId'],
    };
  }
  if (changed('description')) body.description = fields.description || null;
  if (changed('eventTypes')) {
    body.eventTypes = eventTypeList(fields.eventTypes);
  }
  if (changed('rateLimitPerSecond')) {
    const rateLimit = fields.rateLimitPerSecond.trim();
    body.rateLimitPerSecond = rateLimit ? numberOrText(rateLimit) : null;
  }
  return body;
}

/** The API's messages, each with the field it is about, if it is about one. */
export interface Problems {
  fields: Partial<Record<FieldName, string[]>>;
  /** The messages that name no field of the form. */
  rest: string[];
}

export function sortMessages(messages: string[]): Problems {
  const problems: Problems = { fields: {}, rest: [] };
  for (const message of messages) {
    const field = FIELD_NAMES.find((name) =>
      openingsOf(name).some((opening) => message.startsWith(opening)),
    );
    if (field) (problems.fields[field] ??= []).push(message);
    else problems.rest.push(message);
  }
  return problems;
}

/** How a message about this field starts: with its name, but for one. */
function openingsOf(name: FieldName): string[] {
  return name === 'eventTypes'
    ? ['eventTypes ', 'each event type ']
    : [`${name} `];
}

/** What the form gets back when it was refused. */
export type EndpointFormState = {
  /** What was typed, for the inputs to keep. Never the bot token. */
  typed: Fields;
  /** The chosen type (the form for a new endpoint). */
  type?: string;
  /** What the form was opened with (the form for an existing one). */
  was?: Fields;
  problems: Problems;
} | null;
