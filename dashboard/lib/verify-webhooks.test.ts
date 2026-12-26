import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { VERIFY_DOCS_URL, VERIFY_SNIPPET } from './verify-webhooks.ts';

// The dashboard shows a copy of the example in docs/receiving-webhooks.md. It
// can't read the file when it runs (its own image wouldn't have it), so this
// keeps them alike.
const PAGE = 'docs/receiving-webhooks.md';
const page = readFileSync(new URL(`../../${PAGE}`, import.meta.url), 'utf8');
const HEADING = '## Verifying a webhook';

describe('the webhook verification example', () => {
  const section = page.slice(page.indexOf(`\n${HEADING}\n`));

  it('is the one in the docs', () => {
    const [, snippet] = section.match(/```ts\n([\s\S]*?)\n```/) ?? [];
    assert.equal(VERIFY_SNIPPET, snippet);
  });

  it('links to that section of the docs', () => {
    // GitHub's anchor for a heading: lower case, no punctuation, dashes.
    const anchor = HEADING.replace('## ', '')
      .toLowerCase()
      .replace(/[^a-z0-9 -]/g, '')
      .replaceAll(' ', '-');
    assert.ok(VERIFY_DOCS_URL.endsWith(`/${PAGE}#${anchor}`), anchor);
    assert.ok(page.includes(`\n${HEADING}\n`));
  });
});

// People copy it, so it is run here as they would run it. A receiver also gets
// requests that no Hookrelay sent, from any scanner: those are refused, not an
// error.
describe('running the verification example', () => {
  const folder = mkdtempSync(join(tmpdir(), 'hookrelay-verify-'));
  let verify: (
    secret: string,
    headers: Record<string, string>,
    rawBody: string,
  ) => boolean;
  before(async () => {
    const file = join(folder, 'verify.mts');
    writeFileSync(file, `${VERIFY_SNIPPET}\nexport { verify };\n`);
    ({ verify } = await import(pathToFileURL(file).href));
  });
  after(() => rmSync(folder, { recursive: true }));

  const key = Buffer.from('a test key of 32 bytes, not more');
  const secret = `whsec_${key.toString('base64')}`;
  const body = '{"id":"evt_1","type":"order.paid"}';
  const signature = (timestamp: string) =>
    createHmac('sha256', key)
      .update(`evt_1.${timestamp}.${body}`)
      .digest('base64');
  /** The headers Hookrelay sends, at this time. */
  const headers = (timestamp = `${Math.floor(Date.now() / 1000)}`) => ({
    'webhook-id': 'evt_1',
    'webhook-timestamp': timestamp,
    'webhook-signature': `v1,${signature(timestamp)}`,
  });

  it('accepts a request signed now, also with a second signature', () => {
    const request = headers();
    assert.equal(verify(secret, request, body), true);
    const two = `v1,c29tZXRoaW5nIGVsc2U= ${request['webhook-signature']}`;
    assert.equal(
      verify(secret, { ...request, 'webhook-signature': two }, body),
      true,
    );
  });

  for (const missing of [
    'webhook-id',
    'webhook-timestamp',
    'webhook-signature',
  ]) {
    it(`refuses a request without ${missing}`, () => {
      const request: Record<string, string> = headers();
      delete request[missing];
      assert.equal(verify(secret, request, body), false);
    });
  }

  it('refuses a wrong signature and a changed body', () => {
    const forged = { ...headers(), 'webhook-signature': 'v1,Zm9yZ2Vk' };
    assert.equal(verify(secret, forged, body), false);
    assert.equal(verify(secret, headers(), `${body} `), false);
  });

  it('refuses a time that is old, far ahead or no time, even if signed', () => {
    const now = Math.floor(Date.now() / 1000);
    for (const timestamp of [`${now - 301}`, `${now + 400}`, 'soon']) {
      assert.equal(verify(secret, headers(timestamp), body), false, timestamp);
    }
  });
});
