import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Request } from 'express';
import { EnvironmentVariables } from '../config/env.validation.js';
import { bearerToken, secretsEqual } from './api-key.js';

/** Protects application management with the ADMIN_API_KEY env var. */
@Injectable()
export class AdminGuard implements CanActivate {
  private readonly adminKey: string;

  constructor(config: ConfigService<EnvironmentVariables, true>) {
    this.adminKey = config.get('ADMIN_API_KEY', { infer: true });
  }

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<Request>();
    const token = bearerToken(request.headers.authorization);
    if (!token || !secretsEqual(token, this.adminKey)) {
      throw new UnauthorizedException('Invalid admin key');
    }
    return true;
  }
}
