import { createParamDecorator, ExecutionContext } from '@nestjs/common';
import type {
  AuthenticatedApplication,
  AuthenticatedRequest,
} from './authenticated-request.js';

/** Injects the application authenticated by ApiKeyGuard into a handler. */
export const CurrentApplication = createParamDecorator(
  (_data: unknown, context: ExecutionContext): AuthenticatedApplication =>
    context.switchToHttp().getRequest<AuthenticatedRequest>().application,
);
