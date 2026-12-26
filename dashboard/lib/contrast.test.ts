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

// ---- the palette ------------------------------------------------------------

// Text and what it stands on (WCAG 1.4.3: 4.5:1 for text under 24px).
const TEXT: [colour: string, background: string][] = [
  ['text', 'bg'], // the page, code blocks
  ['text', 'surface'], // the top bar, panels, tables, inputs, buttons
  ['muted', 'bg'], // the crumbs, tabs, the grey badge
  ['muted', 'surface'], // column headers, notes, placeholders
  ['accent', 'bg'], // links on the page
  ['accent', 'surface'], // links in panels and tables
  ['on-accent', 'accent'], // the primary button
  ['good', 'good-bg'], // the green badge, "Endpoint deleted."
  ['warn', 'warn-bg'], // the amber badge
  ['warn', 'bg'], // the refresh hint
  ['bad', 'bad-bg'], // the red badge
  ['bad', 'surface'], // errors in tables and forms, "Delete"
  ['bad', 'bg'], // "Invalid event type" above the list
];
// Not text, but needed to see a control or its state (WCAG 1.4.11: 3:1).
const NOT_TEXT: [colour: string, background: string][] = [
  ['border-input', 'surface'], // the outline of a text box
  ['border-input', 'bg'], // ... also where it is on the page itself
  ['accent', 'bg'], // the focus ring of a wide table
  ['accent', 'surface'],
  ['bad', 'surface'], // the outline of a refused field
  ['good', 'bg'], // the dot beside the overview's answer
  ['warn', 'bg'],
  ['bad', 'bg'],
  ['muted', 'bg'],
  ['chart-delivered', 'surface'], // the parts of a bar, in a panel
  ['chart-waiting', 'surface'],
  ['chart-failed', 'surface'],
  ['surface', 'chart-failed'], // the stripes across a failed part
];
// Lines that nothing depends on seeing: the edges of cards, table rows, and
// buttons (their words already say that they are buttons).
const DECORATIVE = ['border', 'bad-bg'];

// The stylesheet, read as text: a colour or a combination can't get into the
// app without these tests knowing about it.
const css = readFileSync(
  new URL('../app/globals.css', import.meta.url),
  'utf8',
).replaceAll(/\/\*[\s\S]*?\*\//g, ''); // without the comments

const DARK =
  /@media \(prefers-color-scheme: dark\) \{\s*:root \{([^}]*)\}\s*\}/;
const LIGHT = /:root \{([^}]*)\}/;
const darkBlock = DARK.exec(css)?.[1] ?? '';
const lightBlock = LIGHT.exec(css.replace(DARK, ''))?.[1] ?? '';
/** Every rule but the two that define the variables. */
const rules = css.replace(DARK, '').replace(LIGHT, '');

/** The `--name: value;` lines of a theme's block. */
const variables = (block: string) =>
  new Map(
    [...block.matchAll(/--([\w-]+):\s*([^;]+);/g)].map(
      ([, name, value]) => [name, value.trim()] as const,
    ),
  );
const themes = {
  light: variables(lightBlock),
  dark: variables(darkBlock),
};

/** Every `property: value` of every rule, with the rule's selector. */
const declarations = [...rules.matchAll(/([^{}]+)\{([^{}]*)\}/g)].flatMap(
  ([, selector, body]) =>
    body
      .split(';')
      .filter((line) => line.includes(':'))
      .map((line) => {
        const [property, ...value] = line.split(':');
        return {
          selector: selector.trim(),
          property: property.trim(),
          value: value.join(':').trim(),
        };
      }),
);

/** The variables a value refers to: `1px solid var(--border)` → `border`. */
const used = (value: string) =>
  [...value.matchAll(/var\(--([\w-]+)\)/g)].map(([, name]) => name);

const isText = (property: string) => property === 'color';
const isBackground = (property: string) =>
  /^background(-color)?$/.test(property);
/** Borders, the focus ring, and what an SVG is painted with. */
const isLine = (property: string) =>
  /^(border(-(top|right|bottom|left|color))?|outline(-color)?|fill|stroke)$/.test(
    property,
  );

describe('the two themes', () => {
  it('say which of them is on, for inputs and scrollbars', () => {
    assert.match(lightBlock, /color-scheme:\s*light;/);
    assert.match(darkBlock, /color-scheme:\s*dark;/);
  });

  it('define the same colours', () => {
    const colours = (theme: Map<string, string>) =>
      [...theme]
        .filter(([, value]) => value.startsWith('#'))
        .map(([name]) => name)
        .sort();
    assert.deepEqual(colours(themes.dark), colours(themes.light));
  });

  it('are the only places where a colour is written out', () => {
    const coloured = declarations.filter(
      ({ property }) =>
        isText(property) || isBackground(property) || isLine(property),
    );
    for (const { selector, property, value } of coloured) {
      const rest = value
        .replaceAll(/var\(--[\w-]+\)/g, '')
        .replaceAll(/-?[\d.]+(px|em|rem|%)?/g, '')
        .replaceAll(
          /\b(solid|dashed|none|transparent|inherit|currentColor)\b/g,
          '',
        )
        .trim();
      assert.equal(rest, '', `${selector} { ${property}: ${value} }`);
    }
  });

  it('use no variable that isn’t defined', () => {
    for (const { selector, value } of declarations) {
      for (const name of used(value)) {
        assert.ok(themes.light.has(name), `--${name}, used by ${selector}`);
      }
    }
  });
});

describe('every colour in use has a checked pair', () => {
  const listed = (
    pairs: [string, string][],
    colour: string,
    background: string,
  ) => pairs.some(([c, b]) => c === colour && b === background);

  it('as text or as a background', () => {
    for (const { selector, property, value } of declarations) {
      for (const name of used(value)) {
        if (isText(property)) {
          assert.ok(
            TEXT.some(([c]) => c === name),
            `${selector}: --${name}`,
          );
        }
        if (isBackground(property)) {
          assert.ok(
            TEXT.some(([, b]) => b === name),
            `${selector}: --${name}`,
          );
        }
      }
    }
  });

  // A rule that sets both shows that exact pair.
  it('where one rule sets both', () => {
    for (const selector of new Set(declarations.map((d) => d.selector))) {
      const lines = declarations.filter((d) => d.selector === selector);
      const colour = lines.find((d) => isText(d.property));
      const background = lines.find((d) => isBackground(d.property));
      if (!colour || !background) continue;
      const [c] = used(colour.value);
      const [b] = used(background.value);
      assert.ok(listed(TEXT, c, b), `${selector}: --${c} on --${b}`);
    }
  });

  it('as a line, or as one that is only decoration', () => {
    for (const { selector, property, value } of declarations) {
      if (!isLine(property)) continue;
      for (const name of used(value)) {
        const checked = NOT_TEXT.some(([c]) => c === name);
        assert.ok(checked || DECORATIVE.includes(name), `${selector}: ${name}`);
      }
    }
  });

  // --border is decoration: it must not be what shows where to type or choose.
  it('as the outline of a text box or a select, never a decorative one', () => {
    const outlines = declarations.filter(
      ({ selector, property }) =>
        /\b(input|textarea|select)\b/.test(selector) && isLine(property),
    );
    assert.ok(outlines.length > 0);
    for (const { selector, value } of outlines) {
      for (const name of used(value)) {
        assert.ok(
          NOT_TEXT.some(([c]) => c === name),
          `${selector}: --${name}`,
        );
      }
    }
  });
});

for (const [theme, colours] of Object.entries(themes)) {
  describe(`contrast in the ${theme} theme`, () => {
    const hex = (name: string) => {
      const value = colours.get(name);
      assert.match(value ?? '', /^#[0-9a-f]{6}$/i, `--${name} in ${theme}`);
      return value!;
    };
    for (const [pairs, minimum] of [
      [TEXT, 4.5],
      [NOT_TEXT, 3],
    ] as const) {
      for (const [colour, background] of pairs) {
        it(`--${colour} on --${background} has ${minimum}:1`, () => {
          const ratio = contrastRatio(hex(colour), hex(background));
          assert.ok(ratio >= minimum, `only ${ratio.toFixed(2)}:1`);
        });
      }
    }
  });
}
