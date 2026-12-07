import { ConfigService } from '@nestjs/config';
import { EnvironmentVariables } from './env.validation.js';

/** ConfigService typed against our env schema: `config.get('PORT', { infer: true })`. */
export type AppConfigService = ConfigService<EnvironmentVariables, true>;
