import type { Request } from 'express';

export interface AuthenticatedApplication {
  id: string;
  name: string;
}

export interface AuthenticatedRequest extends Request {
  application: AuthenticatedApplication;
}
