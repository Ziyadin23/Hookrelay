import type { ConfigService } from '@nestjs/config';
import type { LookupAddress } from 'node:dns';
import { isIP } from 'node:net';
import type { EnvironmentVariables } from '../config/env.validation.js';
import type { Resolver } from './dns-resolver.js';
import {
  BlockedUrlError,
  UnresolvableHostError,
  UrlPolicy,
} from './url-policy.js';

/** A DNS server that answers `addresses` for every host, and remembers who asked about what. */
function dnsAnswering(...addresses: string[]) {
  const asked: string[] = [];
  const resolve: Resolver = async (hostname) => {
    asked.push(hostname);
    return addresses.map((address): LookupAddress => ({
      address,
      family: isIP(address),
    }));
  };
  return { resolve, asked };
}

function policyWith(resolve: Resolver, allowPrivate = false): UrlPolicy {
  const config = {
    get: () => allowPrivate,
  } as unknown as ConfigService<EnvironmentVariables, true>;
  return new UrlPolicy(config, resolve);
}

describe('UrlPolicy.assertAllowed (save-time check)', () => {
  it('asks the injected resolver about a host name and accepts public addresses', async () => {
    const dns = dnsAnswering('93.184.215.14');
    await expect(
      policyWith(dns.resolve).assertAllowed('https://hooks.example.com/x'),
    ).resolves.toBeUndefined();
    expect(dns.asked).toEqual(['hooks.example.com']);
  });

  it('refuses a host name that resolves to a private address, and names it', async () => {
    const dns = dnsAnswering('10.0.0.5');
    await expect(
      policyWith(dns.resolve).assertAllowed('https://internal.example.com/'),
    ).rejects.toThrow(
      new BlockedUrlError(
        'URL resolves to a private or reserved address (10.0.0.5)',
      ),
    );
  });

  it('refuses when only one of several addresses is private', async () => {
    const dns = dnsAnswering('93.184.215.14', '169.254.169.254');
    await expect(
      policyWith(dns.resolve).assertAllowed('https://mixed.example.com/'),
    ).rejects.toThrow(/169\.254\.169\.254/);
  });

  it('checks an IP literal without asking DNS', async () => {
    const dns = dnsAnswering('93.184.215.14');
    const policy = policyWith(dns.resolve);
    await expect(
      policy.assertAllowed('http://93.184.215.14/hook'),
    ).resolves.toBeUndefined();
    await expect(policy.assertAllowed('http://[::1]/hook')).rejects.toThrow(
      /::1/,
    );
    expect(dns.asked).toEqual([]);
  });

  it('reports a host that does not resolve as UnresolvableHostError, still a BlockedUrlError', async () => {
    const resolve: Resolver = () => Promise.reject(new Error('ENOTFOUND'));
    const error = await policyWith(resolve)
      .assertAllowed('https://nowhere.example.com/')
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UnresolvableHostError);
    expect(error).toBeInstanceOf(BlockedUrlError);
    expect((error as Error).message).toBe(
      'Could not resolve host "nowhere.example.com"',
    );
  });

  it('checks nothing, and resolves nothing, when private URLs are allowed', async () => {
    const dns = dnsAnswering('127.0.0.1');
    const policy = policyWith(dns.resolve, true);
    await expect(
      policy.assertAllowed('http://localhost:4000/hook'),
    ).resolves.toBeUndefined();
    expect(dns.asked).toEqual([]);
  });
});
