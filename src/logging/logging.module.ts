import { DynamicModule, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { IncomingMessage } from 'node:http';
import { LoggerModule } from 'nestjs-pino';
import { EnvironmentVariables, NodeEnv } from '../config/env.validation.js';
import { assignRequestId } from './request-id.js';

/**
 * Structured JSON logs (pino): one JSON object per line with level, time,
 * service and any fields we pass (requestId, eventId, deliveryId, ...), so a
 * log platform can filter "everything that happened to event X".
 * In development they are pretty-printed instead.
 */
@Module({})
export class LoggingModule {
  static forRoot(service: 'api' | 'worker'): DynamicModule {
    return {
      module: LoggingModule,
      imports: [
        LoggerModule.forRootAsync({
          inject: [ConfigService],
          useFactory: (config: ConfigService<EnvironmentVariables, true>) => ({
            pinoHttp: {
              level: config.get('LOG_LEVEL', { infer: true }),
              base: { service },
              genReqId: assignRequestId,
              // Keep request logs small; never log headers (API keys live there).
              serializers: {
                req: (req: IncomingMessage & { id?: string }) => ({
                  id: req.id, // the request ID, on every log line of the request
                  method: req.method,
                  url: req.url,
                }),
                res: (res: { statusCode: number }) => ({
                  statusCode: res.statusCode,
                }),
              },
              autoLogging: {
                ignore: (req: IncomingMessage) =>
                  req.url?.startsWith('/health') ?? false,
              },
              transport:
                config.get('NODE_ENV', { infer: true }) === NodeEnv.Development
                  ? { target: 'pino-pretty', options: { singleLine: true } }
                  : undefined,
            },
          }),
        }),
      ],
    };
  }
}
