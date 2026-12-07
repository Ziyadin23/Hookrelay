import { Global, Module } from '@nestjs/common';
import { UrlPolicy } from './url-policy.js';

@Global()
@Module({ providers: [UrlPolicy], exports: [UrlPolicy] })
export class SecurityModule {}
