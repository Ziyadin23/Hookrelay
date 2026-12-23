import dotenv from 'dotenv';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { EnvironmentVariables } from './env.validation.js';

/**
 * Keeps `.env.example` and the `app-env` block of docker-compose.yml (the
 * environment of the api and worker containers) from drifting apart. Before
 * this test, WORKER_CONCURRENCY and DELIVERY_TIMEOUT_MS were documented in
 * `.env.example` but never reached the containers (#63).
 *
 * Also guards what docker-compose.demo.yml promises: a project of its own,
 * reachable from this machine only.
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

/** The variables a service takes from `.env`: every `${NAME...}` in its lines. */
function takesFromEnv(service: string): string[] {
  const text = serviceLines(service).join('\n');
  return [...text.matchAll(/\$\{([A-Z_][A-Z0-9_]*)/g)].map((match) => match[1]);
}

describe('docker-compose.yml app-env vs .env.example', () => {
  const exampleKeys = Object.keys(dotenv.parse(read('../../.env.example')));
  const appEnv = readAppEnv();

  it('passes every .env.example key to a container, or excludes it on purpose', () => {
    const dashboard = takesFromEnv('dashboard');
    const missing = exampleKeys.filter(
      (key) =>
        !(key in appEnv) && !dashboard.includes(key) && !(key in EXCLUDED),
    );

    expect(missing).toEqual([]);
  });

  it('documents what the dashboard takes from .env', () => {
    const taken = takesFromEnv('dashboard');

    expect(taken).toEqual(
      expect.arrayContaining(['HOOKRELAY_API_KEY', 'DASHBOARD_PASSWORD']),
    );
    expect(taken.filter((key) => !exampleKeys.includes(key))).toEqual([]);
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

  it('makes compose refuse to start without the keys that have no default', () => {
    for (const key of ['ADMIN_API_KEY', 'SECRETS_ENCRYPTION_KEY']) {
      expect(appEnv[key]).toBe('${' + key + ':?set ' + key + ' in .env}');
    }
    // Blank is how the app reads "no previous key".
    expect(appEnv.SECRETS_ENCRYPTION_KEY_PREVIOUS).toBe(
      '${SECRETS_ENCRYPTION_KEY_PREVIOUS:-}',
    );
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

const COMPOSE = '../../docker-compose.yml';
const DEMO = '../../docker-compose.demo.yml';

/** The lines of one service (everything indented under its name). */
function serviceLines(name: string, file = COMPOSE): string[] {
  const lines = read(file).split('\n');
  const start = lines.findIndex((line) => line === `  ${name}:`);
  if (start === -1) throw new Error(`no service "${name}" in ${file}`);
  const body: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() !== '' && !line.startsWith('    ')) break; // next service
    body.push(line);
  }
  return body;
}

/** The entries of the service's `ports:` list, e.g. `127.0.0.1:5432:5432`. */
function publishedPorts(name: string, file = COMPOSE): string[] {
  const lines = serviceLines(name, file);
  const start = lines.findIndex((line) => line === '    ports:');
  if (start === -1) return [];
  const ports: string[] = [];
  for (const line of lines.slice(start + 1)) {
    const match = /^\s+- ['"]?([^'"]+)['"]?\s*$/.exec(line);
    if (!match) break; // the list is over
    ports.push(match[1]);
  }
  return ports;
}

describe('docker-compose.yml published ports', () => {
  // Postgres has a password anyone can read in this file and Redis has none: they
  // are for the processes on this machine (npm run start:dev, the tests), not the
  // LAN. The dashboard speaks plain HTTP, so its password must not cross a network.
  it.each(['postgres', 'redis', 'dashboard'])(
    'publishes %s on the loopback interface only',
    (service) => {
      const ports = publishedPorts(service);

      expect(ports.length).toBeGreaterThan(0);
      for (const port of ports) expect(port).toMatch(/^127\.0\.0\.1:/);
    },
  );

  it('still publishes the API on every interface, because it is the one meant to be reached', () => {
    expect(publishedPorts('api')).toEqual(['3000:3000']);
  });
});

describe('docker-compose.yml restart policies', () => {
  it.each(['api', 'worker', 'dashboard'])(
    'restarts %s unless it was stopped',
    (service) => {
      expect(serviceLines(service)).toContain('    restart: unless-stopped');
    },
  );

  // migrate is a one-shot job that api and worker wait for to complete: restarting
  // it would run the migrations again after every success.
  it('does not restart the one-shot migrate job', () => {
    expect(serviceLines('migrate').join('\n')).not.toContain('restart:');
  });
});

/**
 * The HEALTHCHECK of one Dockerfile stage, written the way a compose
 * `healthcheck:` block states it: `--start-period=10s` is `start_period`, and
 * the shell form of CMD is `CMD-SHELL`.
 */
function dockerfileHealthcheck(
  stage: string,
  dockerfile = '../../Dockerfile',
): Record<string, unknown> {
  const line = read(dockerfile)
    .replaceAll('\\\n', '') // join the continued lines
    .split(/^FROM /m)
    .find((part) => part.split('\n')[0].endsWith(` AS ${stage}`))
    ?.split('\n')
    .find((l) => l.startsWith('HEALTHCHECK '));
  const match = /^HEALTHCHECK (.*?)\s+CMD (.*)$/.exec(line ?? '');
  if (!match) throw new Error(`no HEALTHCHECK in the Dockerfile's "${stage}"`);
  const [, options, command] = match;

  const check: Record<string, unknown> = {
    test: command.startsWith('[')
      ? ['CMD', ...(JSON.parse(command) as string[])]
      : ['CMD-SHELL', command],
  };
  for (const [, name, value] of options.matchAll(/--([a-z-]+)=(\S+)/g)) {
    check[name.replaceAll('-', '_')] = value;
  }
  return check;
}

/** The `healthcheck:` block of one compose service; `{}` if it has none. */
function composeHealthcheck(
  service: string,
  file = COMPOSE,
): Record<string, unknown> {
  const lines = serviceLines(service, file);
  const start = lines.indexOf('    healthcheck:');
  if (start === -1) return {};

  const check: Record<string, unknown> = {};
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === '' || line.trim().startsWith('#')) continue;
    if (!line.startsWith('      ')) break; // the block is over
    const match = /^\s*([a-z_]+): (.+)$/.exec(line);
    if (!match) throw new Error(`cannot read healthcheck line: ${line}`);
    const [, key, value] = match;
    // `test` is a list written ['CMD', ...]: JSON but for the quotes.
    check[key] =
      key === 'test' ? JSON.parse(value.replaceAll("'", '"')) : value;
  }
  return check;
}

describe('docker-compose.yml health checks vs the Dockerfile', () => {
  // Podman builds OCI images, which drop a Dockerfile HEALTHCHECK, so the
  // compose file states each check again (#116). This keeps the copies in step.
  const DASHBOARD = '../../dashboard/Dockerfile';

  it.each([
    [COMPOSE, 'api', '../../Dockerfile'],
    [COMPOSE, 'worker', '../../Dockerfile'],
    [COMPOSE, 'dashboard', DASHBOARD],
    [DEMO, 'api', '../../Dockerfile'],
    [DEMO, 'worker', '../../Dockerfile'],
    [DEMO, 'dashboard', DASHBOARD],
    [DEMO, 'demo', '../../Dockerfile'],
  ])('%s states the same check for %s', (compose, service, dockerfile) => {
    expect(composeHealthcheck(service, compose)).toEqual(
      dockerfileHealthcheck(service, dockerfile),
    );
  });
});

describe('docker-compose.demo.yml', () => {
  const text = read(DEMO);
  /** The names at two spaces of indent, between `services:` and `volumes:`. */
  const services = [
    ...text.split(/^volumes:$/m)[0].matchAll(/^ {2}([a-z]+):$/gm),
  ].map((match) => match[1]);

  it('is a project of its own, so it shares no data with the others', () => {
    expect(text).toMatch(/^name: hookrelay-demo$/m);
    expect(services).toEqual([
      'postgres',
      'redis',
      'migrate',
      'api',
      'worker',
      'dashboard',
      'demo',
    ]);
  });

  it('publishes only the API and the dashboard, to this machine only', () => {
    const published = services.flatMap((name) =>
      publishedPorts(name, DEMO).map((port) => `${name} ${port}`),
    );

    expect(published).toEqual([
      'api 127.0.0.1:${DEMO_API_PORT:-3000}:3000',
      'dashboard 127.0.0.1:${DEMO_DASHBOARD_PORT:-3001}:3001',
    ]);
  });

  // Without a name of its own, a build could take the tag of an image that
  // someone built for something else.
  it('names every image it builds after the project', () => {
    const built = services.filter((name) =>
      serviceLines(name, DEMO).some((line) => line.startsWith('    build:')),
    );

    expect(built).toEqual(['migrate', 'api', 'worker', 'dashboard', 'demo']);
    for (const name of built) {
      expect(serviceLines(name, DEMO)).toContain(
        `    image: hookrelay-demo-${name}`,
      );
    }
  });

  it("takes nothing from a developer's .env but the two ports", () => {
    const taken = new Set(text.match(/\$\{[^}]*\}/g));

    expect([...taken].sort()).toEqual([
      '${DEMO_API_PORT:-3000}',
      '${DEMO_DASHBOARD_PORT:-3001}',
    ]);
  });
});
