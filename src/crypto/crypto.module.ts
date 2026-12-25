import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EnvironmentVariables } from '../config/env.validation.js';
import { SecretCipher } from './secret-cipher.js';

@Global()
@Module({
  providers: [
    {
      provide: SecretCipher,
      inject: [ConfigService],
      useFactory: (config: ConfigService<EnvironmentVariables, true>) =>
        new SecretCipher(
          config.get('SECRETS_ENCRYPTION_KEY', { infer: true }),
          config.get('SECRETS_ENCRYPTION_KEY_PREVIOUS', { infer: true }),
        ),
    },
  ],
  exports: [SecretCipher],
})
export class CryptoModule {}
