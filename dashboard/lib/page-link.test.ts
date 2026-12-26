import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

const root = new URL('..', import.meta.url);
const source = (file: string) => readFileSync(new URL(file, root), 'utf8');

// A click on a link whose page is slow must show something (PageLink), and it
// is easy to forget on the next page: `import Link from 'next/link'` works too.
describe('links inside the dashboard', () => {
  it('are all PageLinks', () => {
    const usingNextLink = ['app', 'components'].flatMap((folder) =>
      readdirSync(new URL(folder, root), { recursive: true, encoding: 'utf8' })
        .map((file) => `${folder}/${file}`)
        .filter((file) => file.endsWith('.tsx'))
        .filter((file) => source(file).includes("from 'next/link'")),
    );

    assert.deepEqual(usingNextLink, ['components/PageLink.tsx']);
  });
});
