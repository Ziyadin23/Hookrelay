import { PageLink } from '@/components/PageLink';

export default function NotFound() {
  return (
    <section className="panel">
      <h1>Not found</h1>
      <p>
        It may belong to another application, or it was deleted.{' '}
        <PageLink href="/events">Back to events</PageLink>
      </p>
    </section>
  );
}
