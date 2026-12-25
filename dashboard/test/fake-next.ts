// What the unit tests need instead of a running Next. It stands in for
// `next/headers` (see next-hooks.ts), which only works inside a Next request: a
// test fills `request` with the headers and cookies of the request it wants.

export const request = {
  headers: new Headers(),
  cookies: new Map<string, { value: string } & Record<string, unknown>>(),
};

/** A request from nobody, with no cookie. */
export function newRequest(headers: Record<string, string> = {}): void {
  request.headers = new Headers(headers);
  request.cookies.clear();
}

/** Is this what redirect('/login') throws? For assert.rejects(). */
export const sendsToLogin = (error: unknown) =>
  (error as { digest?: string }).digest?.startsWith(
    'NEXT_REDIRECT;replace;/login;',
  ) === true;

export async function headers() {
  return request.headers;
}

export async function cookies() {
  return {
    get: (name: string) => request.cookies.get(name),
    set: (name: string, value: string, options: Record<string, unknown>) => {
      request.cookies.set(name, { value, ...options });
    },
    delete: (name: string) => {
      request.cookies.delete(name);
    },
  };
}
