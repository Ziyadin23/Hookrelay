import Link from 'next/link';

export default function NotFound() {
  return (
    <section className="panel">
      <h1>Not found</h1>
      <p>
        It may belong to another application, or it was deleted.{' '}
        <Link href="/events">Back to events</Link>
      </p>
    </section>
  );
}
