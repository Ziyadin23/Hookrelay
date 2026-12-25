import type { Metadata } from 'next';
import Link from 'next/link';
import { SubmitButton } from '@/components/SubmitButton';
import { loginStatus } from '@/lib/session';
import { logOut } from './actions';
import './globals.css';

export const metadata: Metadata = {
  title: 'Hookrelay',
  description: 'Webhook deliveries, attempts and replays',
};

export default async function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const status = await loginStatus();
  return (
    <html lang="en">
      <body>
        <header className="topbar">
          <Link href="/events" className="brand">
            Hookrelay
          </Link>
          {/* Logged out, these would only lead back to the login page. */}
          {status !== 'out' && (
            <nav aria-label="Main">
              <Link href="/events">Events</Link>
              <Link href="/endpoints">Endpoints</Link>
            </nav>
          )}
          {/* There is something to log out of only with a login and a session. */}
          {status === 'in' && (
            <form action={logOut} className="log-out">
              <SubmitButton>Log out</SubmitButton>
            </form>
          )}
        </header>
        <main className="container">{children}</main>
      </body>
    </html>
  );
}
