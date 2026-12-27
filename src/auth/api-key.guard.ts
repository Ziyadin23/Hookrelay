import {
  CanActivate,
  ExecutionContext,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  bearerToken,
  hashApiKey,
  INVALID_API_KEY_MESSAGE,
  looksLikeApiKey,
} from './api-key.js';
import type {
  AuthenticatedApplication,
  AuthenticatedRequest,
} from './authenticated-request.js';
import { recordReplacedKeyUse } from './replaced-key-use.js';

/**
 * Authenticates an application by its API key and attaches it to the request.
 * Every tenant-scoped query then filters by `request.application.id`.
 */
@Injectable()
export class ApiKeyGuard implements CanActivate {
  private readonly logger = new Logger(ApiKeyGuard.name);

  constructor(private readonly prisma: PrismaService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const token = bearerToken(request.headers.authorization);
    if (!token || !looksLikeApiKey(token)) {
      throw new UnauthorizedException('Missing or malformed API key');
    }

    // The current key first, then a replaced one. A rotation only ever moves a
    // key that way, so one that happens in between can't make both lookups miss.
    const hash = hashApiKey(token);
    const application =
      (await this.prisma.application.findUnique({
        where: { apiKeyHash: hash },
        select: { id: true, name: true },
      })) ?? (await this.findByPreviousKey(hash));
    if (!application) {
      throw new UnauthorizedException(INVALID_API_KEY_MESSAGE);
    }

    request.application = application;
    return true;
  }

  /**
   * The application whose replaced key this is, while the overlap of its
   * rotation lasts. Only asked when no current key matches, so a normal request
   * still takes one query. A wrong key takes two index lookups.
   */
  private async findByPreviousKey(
    hash: string,
  ): Promise<AuthenticatedApplication | null> {
    const application = await this.prisma.application.findUnique({
      where: {
        previousApiKeyHash: hash,
        previousKeyExpiresAt: { gt: new Date() },
      },
      select: { id: true, name: true, previousKeyLastUsedAt: true },
    });
    if (!application) return null;
    const { previousKeyLastUsedAt, ...found } = application;
    // Beside the request, not before it: the request neither waits for the
    // write nor fails with it.
    recordReplacedKeyUse(
      this.prisma,
      found.id,
      hash,
      previousKeyLastUsedAt,
    ).catch((error: unknown) => {
      this.logger.warn(
        { applicationId: found.id, error: String(error) },
        'could not record the use of a replaced API key',
      );
    });
    return found;
  }
}
