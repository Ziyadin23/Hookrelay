// Loaded before the unit tests (see "test" in package.json). Next's bundler
// picks the server build of `next/navigation` and gives `next/headers` a request
// to read; plain Node does neither, so this does it for the tests.
import { registerHooks } from 'node:module';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'next/navigation') {
      return nextResolve(
        'next/dist/client/components/navigation.react-server.js',
        context,
      );
    }
    if (specifier === 'next/headers') {
      return nextResolve(
        new URL('./fake-next.ts', import.meta.url).href,
        context,
      );
    }
    return nextResolve(specifier, context);
  },
});
