import type { NextConfig } from 'next';

const config: NextConfig = {
  poweredByHeader: false,
  // The repo root has its own lockfile (the API); this app's root is here.
  outputFileTracingRoot: import.meta.dirname,
  turbopack: { root: import.meta.dirname },
};

export default config;
