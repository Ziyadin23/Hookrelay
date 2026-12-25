import { TestingModule } from '@nestjs/testing';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startDemo, type Demo } from '../scripts/demo.js';
import {
  adminAuth,
  appAuth,
  createTestApp,
  resetDatabase,
  TestContext,
} from './helpers/test-app.js';
import { flushTestRedis } from './helpers/test-redis.js';
import { createTestWorker } from './helpers/test-worker.js';
import { waitFor } from './helpers/wait-for.js';
import { TEST_ENV } from './test-env.js';

/**
 * scripts/demo.ts (the `demo` service of docker-compose.demo.yml) against the
 * real API and worker. The retries are the test environment's short ones.
 */
describe('The demo service (API + worker + demo)', () => {
  let api: TestContext;
  let worker: TestingModule;
  let apiUrl: string;
  let dir: string;
  let keyFile: string;
  let demo: Demo | undefined;

  beforeAll(async () => {
    await flushTestRedis();
    api = await createTestApp();
    worker = await createTestWorker();
    await api.app.listen(0, '127.0.0.1');
    const { port } = api.app.getHttpServer().address() as AddressInfo;
    apiUrl = `http://127.0.0.1:${port}`;
    dir = await mkdtemp(join(tmpdir(), 'hookrelay-demo-'));
    keyFile = join(dir, 'api-key');
  });
  beforeEach(async () => {
    await resetDatabase(api.prisma, worker);
    await rm(keyFile, { force: true });
  });
  afterEach(async () => {
    await demo?.stop();
    demo = undefined;
  });
  afterAll(async () => {
    await worker.close();
    await api.app.close();
    await rm(dir, { recursive: true, force: true });
    await flushTestRedis();
  });

  const start = async (port = 0) => {
    demo = await startDemo({
      apiUrl,
      adminKey: TEST_ENV.ADMIN_API_KEY,
      keyFile,
      port,
      intervalMs: 50,
      outageMs: 1500,
    });
    return demo;
  };
  const savedKey = () => readFile(keyFile, 'utf8');

  interface Endpoint {
    id: string;
    url: string;
    enabled: boolean;
    disabledReason: string | null;
  }
  interface Delivery {
    id: string;
    eventId: string;
    status: string;
    attemptCount: number;
    isReplay: boolean;
  }

  const get = async <T>(path: string): Promise<T> =>
    (
      await api
        .http()
        .get(path)
        .set(appAuth(await savedKey()))
        .expect(200)
    ).body as T;
  const endpoints = async () =>
    (await get<{ data: Endpoint[] }>('/v1/endpoints')).data;
  const endpointAt = async (path: string) =>
    (await endpoints()).find((e) => new URL(e.url).pathname === path)!;
  const deliveries = async (endpointId: string, query = '') =>
    (
      await get<{ data: Delivery[] }>(
        `/v1/endpoints/${endpointId}/deliveries?limit=100${query}`,
      )
    ).data;
  const applications = async () =>
    (await api.http().get('/v1/applications').set(adminAuth).expect(200)).body
      .data as { id: string }[];

  it('shows successes, retries, a disabled endpoint, and a replay that works', async () => {
    const running = await start();
    const health = await fetch(`http://127.0.0.1:${running.port}/health`);
    expect(health.status).toBe(200);
    const healthy = await endpointAt('/healthy');
    const flaky = await endpointAt('/flaky');
    const outage = await endpointAt('/outage');

    await waitFor(async () =>
      (await deliveries(healthy.id)).some((d) => d.status === 'SUCCEEDED'),
    );
    // Refused twice, accepted on the third attempt.
    await waitFor(async () =>
      (await deliveries(flaky.id)).some(
        (d) => d.status === 'SUCCEEDED' && d.attemptCount === 3,
      ),
    );
    const disabled = await waitFor(async () => {
      const now = await endpointAt('/outage');
      return !now.enabled && now;
    });
    expect(disabled.disabledReason).toMatch(/consecutive failed deliveries/);

    // What a visitor does once the receiver is back: enable, then replay.
    await waitFor(async () => Date.now() > running.outageUntil);
    await api
      .http()
      .patch(`/v1/endpoints/${outage.id}`)
      .set(appAuth(await savedKey()))
      .send({ enabled: true })
      .expect(200);
    const [dead] = await deliveries(outage.id, '&status=FAILED');
    const replay = await api
      .http()
      .post(`/v1/events/${dead.eventId}/endpoints/${outage.id}/replay`)
      .set(appAuth(await savedKey()))
      .expect(202);
    await waitFor(async () =>
      (await deliveries(outage.id, '&status=SUCCEEDED')).some(
        (d) => d.id === replay.body.id,
      ),
    );
  });

  it('uses the same application, endpoints and key when started again', async () => {
    const first = await start();
    const key = await savedKey();
    const before = (await endpoints()).map((e) => e.id).sort();
    await first.stop();

    await start(first.port);

    expect(await savedKey()).toBe(key);
    expect(await applications()).toHaveLength(1);
    expect((await endpoints()).map((e) => e.id).sort()).toEqual(before);
  });

  it('gets a new key for the same application when the key file is lost', async () => {
    const first = await start();
    const [application] = await applications();
    await first.stop();
    await rm(keyFile);

    await start(first.port);

    expect((await applications()).map((a) => a.id)).toEqual([application.id]);
    expect(await endpoints()).toHaveLength(3); // the new key works
  });

  it('starts over when the saved key belongs to no application', async () => {
    const first = await start();
    const stale = await savedKey();
    await first.stop();
    await resetDatabase(api.prisma, worker); // the database volume was removed

    await start(first.port);

    expect(await savedKey()).not.toBe(stale);
    expect(await applications()).toHaveLength(1);
    expect(await endpoints()).toHaveLength(3);
  });
});
