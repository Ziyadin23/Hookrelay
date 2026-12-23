import { describeApiProblem } from '@/lib/api-problem';
import { TryAgainButton } from './TryAgainButton';

/** Shown in place of a page whose call to the API failed (see withApiProblem). */
export function ApiProblem({
  status,
  message,
}: {
  status: number;
  message: string;
}) {
  const { title, detail, hint } = describeApiProblem(status, message);
  return (
    <section className="panel error-panel">
      <h1>{title}</h1>
      <p>{detail}</p>
      <p>{hint}</p>
      <TryAgainButton />
    </section>
  );
}
