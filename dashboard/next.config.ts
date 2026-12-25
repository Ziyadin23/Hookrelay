import type { NextConfig } from 'next';

const config: NextConfig = {
  poweredByHeader: false,
  // For the Docker image (Dockerfile): a server with only what it needs. Off
  // otherwise, because `next start` warns about it.
  output: process.env.NEXT_OUTPUT === 'standalone' ? 'standalone' : undefined,
  // The repo root has its own lockfile (the API); this app's root is here.
  outputFileTracingRoot: import.meta.dirname,
  turbopack: { root: import.meta.dirname },
};

export default config;
