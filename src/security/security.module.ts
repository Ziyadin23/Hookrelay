import { Global, Module } from '@nestjs/common';
import { DNS_RESOLVER, systemResolver } from './dns-resolver.js';
import { UrlPolicy } from './url-policy.js';

@Global()
@Module({
  providers: [{ provide: DNS_RESOLVER, useValue: systemResolver }, UrlPolicy],
  exports: [UrlPolicy, DNS_RESOLVER],
})
export class SecurityModule {}
