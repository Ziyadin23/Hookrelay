import { jest } from '@jest/globals';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import type { LookupAddress } from 'node:dns';
import { isIP } from 'node:net';
import type { EnvironmentVariables } from '../config/env.validation.js';
import { DNS_RESOLVER, type Resolver } from './dns-resolver.js';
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

  it('refuses a host name that resolves to a private address, without telling the address', async () => {
    const dns = dnsAnswering('10.0.0.5');
    const error = await policyWith(dns.resolve)
      .assertAllowed('https://internal.example.com/')
      .catch((e: BlockedUrlError) => e);
    expect(error).toBeInstanceOf(BlockedUrlError);
    // The message goes to the API caller; the address is for the server's log.
    expect((error as BlockedUrlError).message).toBe(
      'URL resolves to a private or reserved address',
    );
    expect((error as BlockedUrlError).address).toBe('10.0.0.5');
  });

  it('refuses when only one of several addresses is private', async () => {
    const dns = dnsAnswering('93.184.215.14', '169.254.169.254');
    await expect(
      policyWith(dns.resolve).assertAllowed('https://mixed.example.com/'),
    ).rejects.toMatchObject({ address: '169.254.169.254' }); // the private one
  });

  it('checks an IP literal without asking DNS', async () => {
    const dns = dnsAnswering('93.184.215.14');
    const policy = policyWith(dns.resolve);
    await expect(
      policy.assertAllowed('http://93.184.215.14/hook'),
    ).resolves.toBeUndefined();
    await expect(
      policy.assertAllowed('http://[::1]/hook'),
    ).rejects.toMatchObject({ address: '::1' });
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

describe('UrlPolicy.assertIpLiteralAllowed (send-time check)', () => {
  it.each([
    'http://127.0.0.1:8080/hook',
    'http://[::1]/hook',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::ffff:10.0.0.5]/',
    'http://2130706433/', // 127.0.0.1, which is how the URL parser reads it
    'http://0x7f.1/',
  ])('refuses %s without asking DNS', (url) => {
    const dns = dnsAnswering('93.184.215.14');
    const policy = policyWith(dns.resolve);
    expect(() => policy.assertIpLiteralAllowed(url)).toThrow(BlockedUrlError);
    expect(() => policy.assertIpLiteralAllowed(url)).toThrow(
      /^URL resolves to a private or reserved address$/,
    );
    expect(dns.asked).toEqual([]);
  });

  it('accepts a public IP literal', () => {
    const policy = policyWith(dnsAnswering().resolve);
    expect(() =>
      policy.assertIpLiteralAllowed('https://93.184.215.14/hook'),
    ).not.toThrow();
    expect(() =>
      policy.assertIpLiteralAllowed('https://[2606:2800:21f:cb07::1]/hook'),
    ).not.toThrow();
  });

  it('leaves a host name alone, even one that means loopback: the connection checks it', () => {
    const dns = dnsAnswering('127.0.0.1');
    const policy = policyWith(dns.resolve);
    expect(() =>
      policy.assertIpLiteralAllowed('http://localhost:4000/hook'),
    ).not.toThrow();
    expect(dns.asked).toEqual([]);
  });

  it('checks nothing when private URLs are allowed', () => {
    const policy = policyWith(dnsAnswering().resolve, true);
    expect(() =>
      policy.assertIpLiteralAllowed('http://127.0.0.1:4000/hook'),
    ).not.toThrow();
  });
});

/**
 * ALLOW_PRIVATE_URLS=true switches the SSRF guard off. That is fine for local
 * development and for a self-hosted install that delivers to internal services on
 * purpose, so production may use it too, but it must never be a surprise: the
 * process says so once at startup. The API and the worker both import
 * SecurityModule, which provides UrlPolicy, so both say it.
 */
describe('UrlPolicy at startup', () => {
  let warn: ReturnType<typeof jest.spyOn>;

  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    warn.mockRestore();
  });

  /** Boots just the policy, the way Nest does, with the settings a process would have read. */
  const boot = async (settings: {
    NODE_ENV: string;
    ALLOW_PRIVATE_URLS: boolean;
  }) => {
    const moduleRef = await Test.createTestingModule({
      providers: [
        UrlPolicy,
        { provide: DNS_RESOLVER, useValue: dnsAnswering().resolve },
        {
          provide: ConfigService,
          useValue: { get: (key: keyof typeof settings) => settings[key] },
        },
      ],
    }).compile();
    await moduleRef.init();
    await moduleRef.close();
  };

  it('warns once that SSRF protection is off when private URLs are allowed in production', async () => {
    await boot({ NODE_ENV: 'production', ALLOW_PRIVATE_URLS: true });

    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0])).toContain('SSRF protection is OFF');
    expect(String(warn.mock.calls[0])).toContain('ALLOW_PRIVATE_URLS=true');
  });

  it('stays quiet in development, where .env.example turns private URLs on', async () => {
    await boot({ NODE_ENV: 'development', ALLOW_PRIVATE_URLS: true });

    expect(warn).not.toHaveBeenCalled();
  });

  it('stays quiet in production when private URLs are not allowed', async () => {
    await boot({ NODE_ENV: 'production', ALLOW_PRIVATE_URLS: false });

    expect(warn).not.toHaveBeenCalled();
  });
});
