import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { VERIFY_DOCS_URL, VERIFY_SNIPPET } from './verify-webhooks.ts';

// The dashboard shows a copy of the root README's example. It can't read the
// file when it runs (its own image wouldn't have it), so this keeps them alike.
const readme = readFileSync(
  new URL('../../README.md', import.meta.url),
  'utf8',
);
const HEADING = '## Verifying webhooks (for receivers)';

describe('the webhook verification example', () => {
  const section = readme.slice(readme.indexOf(`\n${HEADING}\n`));

  it('is the one in the root README', () => {
    const [, snippet] = section.match(/```ts\n([\s\S]*?)\n```/) ?? [];
    assert.equal(VERIFY_SNIPPET, snippet);
  });

  it('links to that section of the README', () => {
    // GitHub's anchor for a heading: lower case, no punctuation, dashes.
    const anchor = HEADING.replace('## ', '')
      .toLowerCase()
      .replace(/[^a-z0-9 -]/g, '')
      .replaceAll(' ', '-');
    assert.ok(VERIFY_DOCS_URL.endsWith(`#${anchor}`), anchor);
    assert.ok(readme.includes(`\n${HEADING}\n`));
  });
});
