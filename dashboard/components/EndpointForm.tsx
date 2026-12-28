'use client';

import { PageLink } from '@/components/PageLink';
import { useActionState, useEffect, useRef } from 'react';
import {
  FIELD_NAMES,
  type EndpointFormState,
  type FieldName,
  type Fields,
} from '@/lib/endpoint-form';
import type { Endpoint } from '@/lib/types';
import { SubmitButton } from './SubmitButton';

/**
 * The form for a new endpoint (no `type` yet) or for an existing one, whose type
 * can't be changed. It works without JavaScript: the CSS shows only the fields
 * of the chosen type, and the action sends only those.
 */
export function EndpointForm({
  action,
  initial,
  type,
  cancelHref,
}: {
  action: (
    previous: EndpointFormState,
    form: FormData,
  ) => Promise<EndpointFormState>;
  initial: Fields;
  type?: Endpoint['type'];
  cancelHref: string;
}) {
  const [state, formAction, pending] = useActionState(action, null);
  // React empties a form after an action, so what was typed comes back and is
  // the inputs' default. What the form was opened with comes back too, so that
  // still only the changes are sent on the next attempt.
  const values = state?.typed ?? initial;
  const openedWith = state?.was ?? initial;
  const chosenType = state?.type ?? 'HTTP';
  // Taken off while an attempt is on its way, so that the same message a second
  // time is announced again (as in LoginForm).
  const problems = pending ? undefined : state?.problems;
  const firstInvalid = FIELD_NAMES.find((name) => problems?.fields[name]);

  // After a refusal, to the first field it is about, or else to the message.
  // (Without JavaScript, `autoFocus` does this when the page loads.)
  const form = useRef<HTMLFormElement>(null);
  const message = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!state) return;
    const field = form.current?.querySelector<HTMLElement>(
      '[aria-invalid="true"]',
    );
    (field ?? message.current)?.focus();
  }, [state]);

  /** What every input needs: its name and value, and its error if it has one. */
  const field = (name: FieldName, hintId?: string) => {
    const invalid = Boolean(problems?.fields[name]);
    const describedBy = [hintId, invalid && `${name}-error`]
      .filter(Boolean)
      .join(' ');
    return {
      id: name,
      name,
      defaultValue: values[name],
      autoFocus: name === firstInvalid || undefined,
      'aria-invalid': invalid || undefined,
      'aria-describedby': describedBy || undefined,
    };
  };

  const error = (name: FieldName) =>
    problems?.fields[name] && (
      <p id={`${name}-error`} className="error-text field-error">
        {problems.fields[name].map((text) => (
          <span key={text}>{text}</span>
        ))}
      </p>
    );

  return (
    <form ref={form} action={formAction} className="endpoint-form">
      {type &&
        FIELD_NAMES.map((name) => (
          <input
            key={name}
            type="hidden"
            name={`was.${name}`}
            value={openedWith[name]}
          />
        ))}

      {!type && (
        <fieldset className="field" aria-describedby="type-hint">
          <legend>Type</legend>
          <p id="type-hint" className="field-hint">
            It can’t be changed later.
          </p>
          <label className="choice">
            <input
              type="radio"
              name="type"
              value="HTTP"
              defaultChecked={chosenType !== 'TELEGRAM'}
            />
            HTTP: a signed request to your URL
          </label>
          <label className="choice">
            <input
              type="radio"
              name="type"
              value="TELEGRAM"
              defaultChecked={chosenType === 'TELEGRAM'}
            />
            Telegram: a message from your bot in a chat
          </label>
        </fieldset>
      )}

      {type !== 'TELEGRAM' && (
        <div className="for-http">
          <div className="field">
            <label htmlFor="url">URL</label>
            <p id="url-hint" className="field-hint">
              Each event is sent here as a POST request.
            </p>
            {/* Not type="url": a hidden input that the browser finds invalid
                stops the whole form, and can't say why. */}
            <input
              type="text"
              inputMode="url"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              placeholder="https://example.com/webhooks"
              {...field('url', 'url-hint')}
            />
            {error('url')}
          </div>
        </div>
      )}

      {type !== 'HTTP' && (
        <div className="for-telegram">
          <div className="field">
            <label htmlFor="telegram.botToken">Bot token</label>
            <p id="token-hint" className="field-hint">
              {type
                ? 'Leave empty to keep the token. To change the chat ID, paste the token again: the two are saved together.'
                : 'From @BotFather. It is never sent back to your browser, so paste it again if the form comes back.'}
            </p>
            {/* Not type="password": the browser would offer to save the token as
                the dashboard's password, or fill that password in here. */}
            <input
              type="text"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              {...field('telegram.botToken', 'token-hint')}
            />
            {error('telegram.botToken')}
          </div>
          <div className="field">
            <label htmlFor="telegram.chatId">Chat ID</label>
            <p id="chat-hint" className="field-hint">
              A number (negative for a group), or @channelname.
            </p>
            <input
              type="text"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              {...field('telegram.chatId', 'chat-hint')}
            />
            {error('telegram.chatId')}
          </div>
        </div>
      )}

      <div className="field">
        <label htmlFor="description">Description (optional)</label>
        <textarea rows={2} {...field('description')} />
        {error('description')}
      </div>

      <div className="field">
        <label htmlFor="eventTypes">Event types</label>
        <p id="types-hint" className="field-hint">
          Separate them with commas or spaces. Leave empty to receive every type
          except <code>hookrelay.endpoint.disabled</code>. If you list types,
          only those are sent. To receive everything and also be told when
          Hookrelay disables an endpoint, create a second endpoint that lists
          only <code>hookrelay.endpoint.disabled</code>.
        </p>
        <input
          type="text"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          placeholder="order.paid, order.refunded"
          {...field('eventTypes', 'types-hint')}
        />
        {error('eventTypes')}
      </div>

      <div className="field">
        <label htmlFor="rateLimitPerSecond">Rate limit (per second)</label>
        <p id="rate-hint" className="field-hint">
          Leave empty for no limit.
          {!type && ' A Telegram endpoint then gets 1 per second.'}
        </p>
        <input
          type="text"
          inputMode="numeric"
          autoComplete="off"
          {...field('rateLimitPerSecond', 'rate-hint')}
        />
        {error('rateLimitPerSecond')}
      </div>

      {/* The messages that are about no field. */}
      <div ref={message} role="alert" tabIndex={-1} className="error-text">
        {problems?.rest.map((text) => (
          <p key={text}>{text}</p>
        ))}
      </div>
      <div className="form-actions">
        <SubmitButton variant="primary">
          {type ? 'Save changes' : 'Create endpoint'}
        </SubmitButton>
        <PageLink href={cancelHref}>Cancel</PageLink>
      </div>
    </form>
  );
}
