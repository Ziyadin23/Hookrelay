import { Module } from '@nestjs/common';
import { ConfigModule } from './config/config.module.js';

/** Root module of the API process. */
@Module({
  imports: [
    ConfigModule,
  ],
})
export class AppModule {}
