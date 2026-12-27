import { applyDecorators } from '@nestjs/common';
import { ApiResponse } from '@nestjs/swagger';
import { ErrorResponse } from './error.response.js';

/**
 * The error answers of a route (or of a whole controller) in the API
 * reference: for each status, when it happens. They all have the same body.
 */
export function ApiErrors(
  errors: Partial<
    Record<400 | 401 | 404 | 409 | 413 | 415 | 422 | 503, string>
  >,
) {
  return applyDecorators(
    ...Object.entries(errors).map(([status, description]) =>
      ApiResponse({
        status: Number(status),
        description,
        type: ErrorResponse,
      }),
    ),
  );
}
