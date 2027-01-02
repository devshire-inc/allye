# The production image of the API. Build it from the root of the repository:
#   docker build -f apps/api/Dockerfile -t allye-api .
# It takes no secret: every setting comes from the environment when the container starts.
# scripts/check-tools.mjs compares the two versions with .node-version and package.json.
FROM oven/bun:1.5.0-slim@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d AS bun

FROM node:26.15.1-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS base
# Prisma looks for OpenSSL to choose its engine. tini passes the stop signal on: as process 1, Node would ignore the one
# that the API sends itself after it saved its queue.
RUN apt-get update && apt-get install -y --no-install-recommends openssl tini && rm -rf /var/lib/apt/lists/*
WORKDIR /app

# Bun reads the manifest of every workspace, also for the install of one.
FROM base AS manifests
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
COPY package.json bun.lock bunfig.toml .node-version tsconfig.base.json ./
COPY scripts/check-tools.mjs scripts/check-image.mjs scripts/
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY apps/desktop/package.json apps/desktop/
COPY apps/mobile/package.json apps/mobile/
COPY apps/mcp/package.json apps/mcp/

FROM manifests AS build
COPY apps/api/prisma/schema.prisma apps/api/prisma/
RUN bun install --frozen-lockfile --filter @allye-core/api
COPY apps/api/tsconfig.json apps/api/
COPY apps/api/src apps/api/src
# TypeScript 6, installed beside 7 for other tools, also has a command named tsc: the build stops if that one would run.
RUN bun run --cwd apps/api tsc --version | grep '^Version 7\.' && bun run --cwd apps/api build && rm -rf apps/api/dist/test

# No install script runs here: the Prisma client comes from the build. The folder of apps/api exists only when a
# version differs from the one of the root. Bun also installs the optional peers that the lockfile holds: the Prisma client
# names prisma and typescript, which only the build needs, so they go again.
FROM manifests AS dependencies
RUN bun install --frozen-lockfile --production --ignore-scripts --filter @allye-core/api && mkdir -p apps/api/node_modules && node scripts/check-image.mjs --prune node_modules apps/api/node_modules

FROM base
ENV NODE_ENV=production
COPY --from=dependencies /app/node_modules node_modules
COPY --from=dependencies /app/apps/api/node_modules apps/api/node_modules
COPY --from=build /app/node_modules/.prisma node_modules/.prisma
WORKDIR /app/apps/api
COPY apps/api/package.json ./
COPY apps/api/certs certs
# Read by path at run time, next to the compiled code.
COPY apps/api/src/i18n/locales src/i18n/locales
COPY apps/api/src/common/disposable-domains.json src/common/
COPY --from=build /app/apps/api/dist dist
USER node
EXPOSE 3000
ENTRYPOINT ["tini", "--"]
CMD ["node", "dist/main"]
