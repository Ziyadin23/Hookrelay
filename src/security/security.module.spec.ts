import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { DNS_RESOLVER, type Resolver } from './dns-resolver.js';
import { SecurityModule } from './security.module.js';

/** How many lookups are on libuv's thread pool right now (`dns.lookup` is getaddrinfo). */
const lookupsOnThreadPool = () =>
  process.getActiveResourcesInfo().filter((r) => r === 'GetAddrInfoReqWrap')
    .length;

describe('SecurityModule', () => {
  // libuv runs at most 2 lookups at a time on its pool, so 2 names whose server
  // never answers would stall every other lookup in the process (#125).
  it("resolves customers' host names without libuv's thread pool", async () => {
    const module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
        SecurityModule,
      ],
    }).compile();
    const resolve = module.get<Resolver>(DNS_RESOLVER);

    const before = lookupsOnThreadPool();
    // A reserved name: it goes to this machine's name server, and whatever that
    // answers (or doesn't) is fine, as only the way of asking is under test.
    const lookup = resolve('hookrelay-test.invalid', { all: true }).catch(
      () => undefined,
    );
    // Read at once: a lookup on the pool is pending from the moment it is made.
    expect(lookupsOnThreadPool()).toBe(before);
    await lookup;
  });
});
