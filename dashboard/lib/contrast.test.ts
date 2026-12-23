import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { contrastRatio } from './contrast.ts';

describe('contrastRatio', () => {
  it('is 21 for black on white and 1 for a colour on itself', () => {
    assert.equal(contrastRatio('#000000', '#ffffff'), 21);
    assert.equal(contrastRatio('#336699', '#336699'), 1);
  });

  it('does not depend on which colour is the text', () => {
    assert.equal(
      contrastRatio('#677385', '#f6f7f9'),
      contrastRatio('#f6f7f9', '#677385'),
    );
  });
});

// WCAG 1.4.3: text under 24px (18.67px bold) needs 4.5:1. The muted colour is
// used for 12px text on the page background and on white panels.
describe('the dashboard’s muted text colour', () => {
  const css = readFileSync(
    new URL('../app/globals.css', import.meta.url),
    'utf8',
  );
  const variable = (name: string) => {
    const match = new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{6})`).exec(css);
    assert.ok(match, `--${name} is defined as a 6-digit hex colour`);
    return match[1];
  };

  for (const background of ['bg', 'surface']) {
    it(`has 4.5:1 on --${background}`, () => {
      assert.ok(contrastRatio(variable('muted'), variable(background)) >= 4.5);
    });
  }
});
