# One Dockerfile, three images that share the same build:
#   docker build --target api     -t hookrelay-api .
#   docker build --target worker  -t hookrelay-worker .
#   docker build --target migrate -t hookrelay-migrate .   (runs prisma migrate deploy)
# and `demo`, for docker-compose.demo.yml. The dashboard has its own, in dashboard/.

FROM node:22-alpine AS base
WORKDIR /app

# All dependencies (dev included): needed to compile and to run migrations.
FROM base AS deps
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts

FROM deps AS build
COPY tsconfig.json tsconfig.build.json nest-cli.json prisma.config.ts ./
COPY prisma ./prisma
COPY src ./src
RUN npx prisma generate && npx nest build

# Production dependencies only: a smaller image with less attack surface.
FROM base AS prod-deps
COPY package.json package-lock.json ./
# The prisma CLI is a dev dependency but ALSO an optional peer of @prisma/client,
# so npm marks it "dev or optional" and --omit=dev alone keeps it (along with
# typescript and ~200 MB of tooling the running app never loads).
RUN npm ci --omit=dev --omit=optional --omit=peer --ignore-scripts \
  && npm cache clean --force

# The demo's stand-in for your application and its receivers
# (docker-compose.demo.yml): one script without dependencies, which Node runs as
# it is. package.json says it is an ES module.
FROM base AS demo
COPY package.json scripts/demo.ts ./
# The demo writes the API key here, on a volume the dashboard reads it from. A
# new volume takes this directory's owner.
RUN mkdir /shared && chown node:node /shared
USER node
HEALTHCHECK --interval=5s --timeout=3s --start-period=30s \
  CMD wget -qO- http://127.0.0.1:4000/health || exit 1
CMD ["node", "demo.ts"]

FROM base AS runtime
ENV NODE_ENV=production
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
# Don't run as root: a compromised process can't modify the image or system.
USER node

FROM runtime AS api
EXPOSE 3000
# Liveness, not readiness: /health answers while the process can serve requests
# and asks neither Redis nor Postgres (/health/ready does). Podman's OCI images
# drop HEALTHCHECK, so docker-compose.yml states the same check for the api
# service; src/config/compose-env.spec.ts keeps the two in step.
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s \
  CMD wget -qO- http://127.0.0.1:3000/health || exit 1
# exec form: node is PID 1 and receives SIGTERM directly -> graceful shutdown
CMD ["node", "dist/main.js"]

FROM runtime AS worker
# Liveness, not readiness: the worker has no port, so it beats a file every 10 s
# while all its queue consumers run (src/queue/worker-heartbeat.ts), and this fails
# once the last beat is 30 s old: a blocked event loop, or a consumer that stopped.
# It does not ask Redis or Postgres. Podman builds OCI images unless told
# `--format docker`, and OCI drops HEALTHCHECK, so docker-compose.yml states the
# same check for the worker service (src/config/compose-env.spec.ts compares them).
HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=2 \
  CMD ["node", "dist/worker-healthcheck.js"]
CMD ["node", "dist/worker.js"]

FROM deps AS migrate
COPY prisma.config.ts ./
COPY prisma ./prisma
# Fetch Prisma's schema engine now (npm ci ran with --ignore-scripts), so the
# job needs no network at runtime and can run as the non-root user.
RUN npx prisma version >/dev/null
USER node
CMD ["npx", "prisma", "migrate", "deploy"]
