# The production image of the MCP server. Build it from the root of the repository:
#   docker build -f apps/mcp/Dockerfile -t allye-mcp .
# It takes no secret: every setting comes from the environment when the container starts.
# scripts/check-tools.mjs compares the two versions with .node-version and package.json.
FROM oven/bun:1.5.0-slim@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d AS bun

FROM node:26.15.1-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS base
WORKDIR /app

# Bun reads the manifest of every workspace, also for the install of one.
FROM base AS manifests
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
COPY package.json bun.lock bunfig.toml .node-version tsconfig.base.json ./
COPY scripts/check-tools.mjs scripts/
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY apps/desktop/package.json apps/desktop/
COPY apps/mobile/package.json apps/mobile/
COPY apps/mcp/package.json apps/mcp/

FROM manifests AS build
RUN bun install --frozen-lockfile --ignore-scripts --filter @allye-core/mcp
COPY apps/mcp/tsconfig.json apps/mcp/tsconfig.build.json apps/mcp/
COPY apps/mcp/src apps/mcp/src
# TypeScript 6, installed beside 7 for other tools, also has a command named tsc: the build stops if that one would run.
RUN bun run --cwd apps/mcp tsc --version | grep '^Version 7\.' && bun run --cwd apps/mcp build

# The folder of apps/mcp exists only when a version differs from the one of the root.
FROM manifests AS dependencies
RUN bun install --frozen-lockfile --production --ignore-scripts --filter @allye-core/mcp && mkdir -p apps/mcp/node_modules

FROM base
ENV NODE_ENV=production ALLYE_TRANSPORT_MODE=http ALLYE_HTTP_HOST=0.0.0.0 ALLYE_HTTP_PORT=3000
COPY --from=dependencies /app/node_modules node_modules
COPY --from=dependencies /app/apps/mcp/node_modules apps/mcp/node_modules
WORKDIR /app/apps/mcp
# The server reads its version from it.
COPY apps/mcp/package.json ./
COPY --from=build /app/apps/mcp/dist dist
USER node
EXPOSE 3000
# The server handles the stop signal itself, so it can be process 1.
CMD ["node", "dist/main.js"]
