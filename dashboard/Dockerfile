# The dashboard's image. It runs Next's standalone server: the built app and only
# the parts of node_modules it uses.
#   docker build -t hookrelay-dashboard dashboard

FROM node:22-alpine AS base
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1

FROM base AS deps
COPY package.json package-lock.json ./
RUN npm ci

# .dockerignore keeps every .env file out: `next build` would copy .env and
# .env.production into the output, and use the others while it builds.
FROM deps AS build
COPY . .
ENV NEXT_OUTPUT=standalone
RUN npm run build

FROM base AS dashboard
ENV NODE_ENV=production
# The server listens on HOSTNAME, which a container otherwise has set to its ID.
ENV HOSTNAME=0.0.0.0
ENV PORT=3001
COPY --from=build /app/.next/standalone ./
COPY --from=build /app/.next/static ./.next/static
# Don't run as root: a compromised process can't modify the image or system.
USER node
EXPOSE 3001
# Liveness, not readiness: /health answers without the API. Podman's OCI images
# drop HEALTHCHECK, so both compose files state the same check
# (src/config/compose-env.spec.ts keeps them in step).
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s \
  CMD wget -qO- http://127.0.0.1:3001/health || exit 1
# exec form: node is PID 1 and receives SIGTERM directly
CMD ["node", "server.js"]
