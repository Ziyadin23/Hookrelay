import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { LoginForm } from '@/components/LoginForm';
import { MIN_PASSWORD_LENGTH, readLoginConfig } from '@/lib/login-config';
import { loginStatus } from '@/lib/session';

export const metadata: Metadata = { title: 'Log in · Hookrelay' };

export const dynamic = 'force-dynamic';

export default async function LoginPage() {
  // Logged in already, or there is no login: nothing to do here.
  if ((await loginStatus()) !== 'out') redirect('/');
  const login = readLoginConfig(process.env);

  if (login.state === 'setup') {
    const noKey =
      !process.env.HOOKRELAY_API_KEY && !process.env.HOOKRELAY_API_KEY_FILE;
    return (
      <section className="panel error-panel login">
        <h1>The dashboard isn’t set up</h1>
        <p>{login.problem}</p>
        <p>
          Set <code>DASHBOARD_PASSWORD</code> (at least {MIN_PASSWORD_LENGTH}{' '}
          characters) where the dashboard runs, for example in{' '}
          <code>dashboard/.env.local</code> (<code>.env</code> with Docker
          Compose), and restart it. Behind a proxy with its own login, set{' '}
          <code>DASHBOARD_LOGIN=off</code> instead.
        </p>
        {noKey && (
          <p>
            It also needs <code>HOOKRELAY_API_KEY</code>, the API key of an
            application.
          </p>
        )}
      </section>
    );
  }

  return (
    <section className="panel login">
      <h1>Log in</h1>
      <LoginForm />
    </section>
  );
}
