import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  bearerToken,
  hashApiKey,
  INVALID_API_KEY_MESSAGE,
  looksLikeApiKey,
} from './api-key.js';
import type { AuthenticatedRequest } from './authenticated-request.js';

/**
 * Authenticates an application by its API key and attaches it to the request.
 * Every tenant-scoped query then filters by `request.application.id`.
 */
@Injectable()
export class ApiKeyGuard implements CanActivate {
  constructor(private readonly prisma: PrismaService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const token = bearerToken(request.headers.authorization);
    if (!token || !looksLikeApiKey(token)) {
      throw new UnauthorizedException('Missing or malformed API key');
    }

    const application = await this.prisma.application.findUnique({
      where: { apiKeyHash: hashApiKey(token) },
      select: { id: true, name: true },
    });
    if (!application) {
      throw new UnauthorizedException(INVALID_API_KEY_MESSAGE);
    }

    request.application = application;
    return true;
  }
}
