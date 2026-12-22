import type { ReactNode } from 'react';
import { ApiError } from '@/lib/api';
import { ApiProblem } from './ApiProblem';

/**
 * Wraps a page so that a failed call to the API is shown as a panel, not thrown
 * to the error boundary: in a production build Next.js replaces the message of
 * an error thrown from a Server Component with a generic text and a digest, so
 * "Can't reach the Hookrelay API at ..." would never reach the person looking
 * at the page. Anything else (notFound(), redirect(), a bug) is rethrown.
 */
export function withApiProblem<Props>(
  page: (props: Props) => Promise<ReactNode>,
) {
  return async function PageWithApiProblem(props: Props) {
    try {
      return await page(props);
    } catch (error) {
      if (error instanceof ApiError) {
        return <ApiProblem status={error.status} message={error.message} />;
      }
      throw error;
    }
  };
}
