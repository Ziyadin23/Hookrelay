import dotenv from 'dotenv';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { EnvironmentVariables } from './env.validation.js';

/**
 * Keeps `.env.example` and the `app-env` block of docker-compose.yml (the
 * environment of the api and worker containers) from drifting apart. Before
 * this test, WORKER_CONCURRENCY and DELIVERY_TIMEOUT_MS were documented in
 * `.env.example` but never reached the containers (#63).
 */

/** `.env.example` keys that are deliberately NOT in `app-env`, and why. */
const EXCLUDED: Record<string, string> = {
  NODE_ENV: 'the Dockerfile sets NODE_ENV=production in the runtime images',
  PORT: 'the port mapping is fixed at 3000:3000, so the container must listen on 3000',
};

const read = (path: string) =>
  readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8');

/** The `KEY: value` lines under `environment: &app-env`, as raw strings. */
function readAppEnv(): Record<string, string> {
  const lines = read('../../docker-compose.yml').split('\n');
  const indentOf = (line: string) => line.length - line.trimStart().length;

  const start = lines.findIndex((line) => line.includes('&app-env'));
  if (start === -1)
    throw new Error('no "&app-env" block in docker-compose.yml');

  const entries: Record<string, string> = {};
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === '' || line.trim().startsWith('#')) continue;
    if (indentOf(line) <= indentOf(lines[start])) break; // the block is over
    const match = /^\s*([A-Z][A-Z0-9_]*):\s*(.*)$/.exec(line);
    if (!match) throw new Error(`cannot read app-env line: ${line}`);
    entries[match[1]] = match[2];
  }
  return entries;
}

describe('docker-compose.yml app-env vs .env.example', () => {
  const exampleKeys = Object.keys(dotenv.parse(read('../../.env.example')));
  const appEnv = readAppEnv();

  it('passes every .env.example key to the containers, or excludes it on purpose', () => {
    const missing = exampleKeys.filter(
      (key) => !(key in appEnv) && !(key in EXCLUDED),
    );

    expect(missing).toEqual([]);
  });

  it('has no stale exclusions', () => {
    const stale = Object.keys(EXCLUDED).filter(
      (key) => !exampleKeys.includes(key) || key in appEnv,
    );

    expect(stale).toEqual([]);
  });

  it('passes no setting that .env.example does not document', () => {
    const undocumented = Object.keys(appEnv).filter(
      (key) => !exampleKeys.includes(key),
    );

    expect(undocumented).toEqual([]);
  });

  it('uses the default from env.validation.ts for every setting that has one', () => {
    const defaults = new EnvironmentVariables() as unknown as Record<
      string,
      string | number | boolean | undefined
    >;
    const wrong: string[] = [];
    for (const [key, value] of Object.entries(appEnv)) {
      if (defaults[key] === undefined) continue; // no default: set by compose
      const expected = '${' + key + ':-' + String(defaults[key]) + '}';
      if (value !== expected) wrong.push(`${key}: ${value} (want ${expected})`);
    }

    expect(wrong).toEqual([]);
  });
});
