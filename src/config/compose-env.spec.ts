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
 * reachable from this machine only. And what docker-compose.prod.yml promises a
 * server: every secret required, only Caddy published.
 */

/** `.env.example` keys that are deliberately NOT in `app-env`, and why. */
const EXCLUDED: Record<string, string> = {
  NODE_ENV: 'the Dockerfile sets NODE_ENV=production in the runtime images',
  PORT: 'the port mapping is fixed at 3000:3000, so the container must listen on 3000',
};

const read = (path: string) =>
  readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8');

const COMPOSE = '../../docker-compose.yml';
const DEMO = '../../docker-compose.demo.yml';
const PROD = '../../docker-compose.prod.yml';

/** The `KEY: value` lines under `environment: &app-env`, as raw strings. */
function readAppEnv(file = COMPOSE): Record<string, string> {
  const lines = read(file).split('\n');
  const indentOf = (line: string) => line.length - line.trimStart().length;

  const start = lines.findIndex((line) => line.includes('&app-env'));
  if (start === -1) throw new Error(`no "&app-env" block in ${file}`);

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
function takesFromEnv(service: string, file = COMPOSE): string[] {
  const text = serviceLines(service, file).join('\n');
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

/** The names at two spaces of indent, between `services:` and `volumes:`. */
function serviceNames(file = COMPOSE): string[] {
  const block = read(file)
    .split(/^services:$/m)[1]
    .split(/^volumes:$/m)[0];
  return [...block.matchAll(/^ {2}([a-z]+):$/gm)].map((match) => match[1]);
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
    [PROD, 'api', '../../Dockerfile'],
    [PROD, 'worker', '../../Dockerfile'],
    [PROD, 'dashboard', DASHBOARD],
  ])('%s states the same check for %s', (compose, service, dockerfile) => {
    expect(composeHealthcheck(service, compose)).toEqual(
      dockerfileHealthcheck(service, dockerfile),
    );
  });
});

describe('docker-compose.demo.yml', () => {
  const text = read(DEMO);
  const services = serviceNames(DEMO);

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

/** What a server must set. There is no default that would work by accident. */
const REQUIRED = [
  'API_DOMAIN',
  'DASHBOARD_DOMAIN',
  'ADMIN_API_KEY',
  'SECRETS_ENCRYPTION_KEY',
  'POSTGRES_PASSWORD',
  'REDIS_PASSWORD',
  'DASHBOARD_PASSWORD',
];

/** `.env.example` keys that the server's file does NOT take from .env, and why. */
const NOT_ON_A_SERVER: Record<string, string> = {
  ...EXCLUDED,
  DASHBOARD_LOGIN: 'on a server the dashboard always asks for a password',
};

describe('docker-compose.prod.yml', () => {
  const text = read(PROD);
  const services = serviceNames(PROD);
  const appEnv = readAppEnv(PROD);
  const devExample = dotenv.parse(read('../../.env.example'));
  const prodExample = dotenv.parse(read('../../.env.prod.example'));
  /** Every `${NAME...}` in the file, with the rule that follows the name. */
  const used = [...text.matchAll(/\$\{([A-Z_][A-Z0-9_]*)(:?[-?])?/g)].map(
    ([, name, rule]) => ({ name, rule }),
  );
  const usedNames = [...new Set(used.map(({ name }) => name))];

  it('is a project of its own, so it shares no data with the others', () => {
    expect(text).toMatch(/^name: hookrelay-prod$/m);
    expect(services).toEqual([
      'caddy',
      'postgres',
      'redis',
      'backup',
      'migrate',
      'api',
      'worker',
      'dashboard',
    ]);
  });

  // pg_dump refuses a server newer than itself.
  it('backs up with the Postgres version that it runs', () => {
    const image = (name: string) =>
      serviceLines(name, PROD).find((line) => line.startsWith('    image:'));

    expect(image('backup')).toBe(image('postgres'));
  });

  it('publishes nothing but Caddy', () => {
    const published = services.flatMap((name) =>
      publishedPorts(name, PROD).map((port) => `${name} ${port}`),
    );

    // The same number outside and inside: Caddy redirects to the port it
    // listens on. UDP is HTTP/3.
    expect(published).toEqual([
      'caddy ${HTTP_PORT:-80}:${HTTP_PORT:-80}',
      'caddy ${HTTPS_PORT:-443}:${HTTPS_PORT:-443}',
      'caddy ${HTTPS_PORT:-443}:${HTTPS_PORT:-443}/udp',
    ]);
  });

  it.each(REQUIRED)('refuses to start without %s, and says so', (name) => {
    expect(text).toContain('${' + name + ':?set ' + name + ' in .env');
    expect(used).not.toContainEqual({ name, rule: ':-' });
  });

  // A bare ${NAME} is empty when .env forgets it, without a word.
  it('has no variable that could be silently empty', () => {
    const bare = used.filter(({ rule }) => rule === undefined);

    expect(bare.filter(({ name }) => !REQUIRED.includes(name))).toEqual([]);
  });

  it('never lets an endpoint reach a private address', () => {
    expect(appEnv.ALLOW_PRIVATE_URLS).toBe("'false'");
  });

  it('gives the API and worker what docker-compose.yml gives them', () => {
    const dev = readAppEnv(COMPOSE);

    expect(Object.keys(appEnv).sort()).toEqual(Object.keys(dev).sort());
    // What can be tuned has the same default in both.
    const tunable = Object.entries(dev).filter(([, value]) =>
      value.includes(':-'),
    );
    for (const [key, value] of tunable) {
      if (key === 'ALLOW_PRIVATE_URLS') continue; // fixed on a server
      expect([key, appEnv[key]]).toEqual([key, value]);
    }
  });

  it('passes every .env.example key to a container, or excludes it on purpose', () => {
    const dashboard = takesFromEnv('dashboard', PROD);
    const missing = Object.keys(devExample).filter(
      (key) =>
        !(key in appEnv) &&
        !dashboard.includes(key) &&
        !(key in NOT_ON_A_SERVER),
    );

    expect(missing).toEqual([]);
  });

  it('documents what it takes from .env, and nothing else', () => {
    const documented = [
      ...Object.keys(prodExample),
      ...Object.keys(devExample),
    ];

    expect(usedNames.filter((name) => !documented.includes(name))).toEqual([]);
    expect(
      Object.keys(prodExample).filter((key) => !usedNames.includes(key)),
    ).toEqual([]);
  });

  // `cp .env.prod.example .env` and forgetting a value must stop compose.
  it('leaves every required value blank in .env.prod.example', () => {
    for (const name of REQUIRED) {
      expect([name, prodExample[name]]).toEqual([name, '']);
    }
  });

  it('keeps queued jobs, never lets Redis drop keys, and asks for a password', () => {
    const redis = serviceLines('redis', PROD).join('\n');

    expect(redis).toMatch(/- --appendonly\n\s+- 'yes'/);
    expect(redis).toMatch(/- --maxmemory-policy\n\s+- noeviction/);
    expect(redis).toMatch(/- --requirepass\n\s+- \$\{REDIS_PASSWORD:\?/);
  });

  it('restarts everything but the one-shot migrate job', () => {
    for (const name of services) {
      const lines = serviceLines(name, PROD);
      if (name === 'migrate') {
        expect(lines.join('\n')).not.toContain('restart:');
      } else {
        expect([name, lines]).toEqual([
          name,
          expect.arrayContaining(['    restart: unless-stopped']),
        ]);
      }
    }
  });

  it('caps the log of every container', () => {
    expect(text).toMatch(/^x-logging: &logging$/m);
    expect(text).toMatch(/^ {4}max-size: \S+$/m);
    expect(text).toMatch(/^ {4}max-file: '\d+'$/m);
    for (const name of services) {
      expect([name, serviceLines(name, PROD)]).toEqual([
        name,
        expect.arrayContaining(['    logging: *logging']),
      ]);
    }
  });

  // The images have to be copyable to a server that can't build them.
  it('names every image it builds after the project', () => {
    const built = services.filter((name) =>
      serviceLines(name, PROD).some((line) => line.startsWith('    build:')),
    );

    expect(built).toEqual(['migrate', 'api', 'worker', 'dashboard']);
    for (const name of built) {
      expect(serviceLines(name, PROD)).toContain(
        `    image: hookrelay-prod-${name}`,
      );
    }
  });

  it('gives the worker time to finish what it is sending', () => {
    expect(serviceLines('worker', PROD)).toContain(
      '    stop_grace_period: 30s',
    );
  });
});
