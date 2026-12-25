import { Global, Module } from '@nestjs/common';
import { createDnsResolver, DNS_RESOLVER } from './dns-resolver.js';
import { UrlPolicy } from './url-policy.js';

@Global()
@Module({
  providers: [
    { provide: DNS_RESOLVER, useValue: createDnsResolver() },
    UrlPolicy,
  ],
  exports: [UrlPolicy, DNS_RESOLVER],
})
export class SecurityModule {}
