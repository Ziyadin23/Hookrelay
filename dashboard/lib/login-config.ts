/** Pure (no Next) so it is unit-testable with node --test. */

export const MIN_PASSWORD_LENGTH = 12;

export type LoginConfig =
  | { state: 'on'; password: string }
  /** Switched off on purpose, for a dashboard behind an auth proxy. */
  | { state: 'off' }
  /** Not configured: the dashboard only says what to set, and shows no data. */
  | { state: 'setup'; problem: string };

/**
 * Which of the three states the dashboard is in, from its environment. A
 * `problem` never repeats what was typed: it is shown to anyone who asks.
 */
export function readLoginConfig(
  env: Record<string, string | undefined>,
): LoginConfig {
  const setup = (problem: string): LoginConfig => ({
    state: 'setup',
    problem,
  });

  if (env.DASHBOARD_LOGIN === 'off') return { state: 'off' };
  // A typo must not decide this by accident. Empty counts as not set.
  if (env.DASHBOARD_LOGIN) {
    return setup(
      'DASHBOARD_LOGIN can only be "off". Remove it to keep the login.',
    );
  }

  const password = env.DASHBOARD_PASSWORD;
  if (!password) return setup('DASHBOARD_PASSWORD is not set.');
  // The same rule as the API's ADMIN_API_KEY: everyone can read the example.
  if (/^change-me/i.test(password)) {
    return setup(
      'DASHBOARD_PASSWORD is still the placeholder from .env.example.',
    );
  }
  if (password.length < MIN_PASSWORD_LENGTH) {
    return setup(
      `DASHBOARD_PASSWORD is shorter than ${MIN_PASSWORD_LENGTH} characters.`,
    );
  }
  return { state: 'on', password };
}
