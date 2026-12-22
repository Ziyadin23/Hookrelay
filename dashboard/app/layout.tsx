import type { Metadata } from 'next';
import Link from 'next/link';
import './globals.css';

export const metadata: Metadata = {
  title: 'Hookrelay',
  description: 'Webhook deliveries, attempts and replays',
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en">
      <body>
        <header className="topbar">
          <Link href="/events" className="brand">
            Hookrelay
          </Link>
          <nav aria-label="Main">
            <Link href="/events">Events</Link>
            <Link href="/endpoints">Endpoints</Link>
          </nav>
        </header>
        <main className="container">{children}</main>
      </body>
    </html>
  );
}
