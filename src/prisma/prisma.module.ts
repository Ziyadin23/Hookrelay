import { DynamicModule, Global, Module } from '@nestjs/common';
import { PROCESS_ROLE, PrismaService } from './prisma.service.js';

/** `role` sets the default size of the connection pool (see poolSize). */
@Global()
@Module({})
export class PrismaModule {
  static forRoot(role: 'api' | 'worker'): DynamicModule {
    return {
      module: PrismaModule,
      providers: [{ provide: PROCESS_ROLE, useValue: role }, PrismaService],
      exports: [PrismaService],
    };
  }
}
