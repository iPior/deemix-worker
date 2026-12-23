FROM node:24.22.0-bookworm-slim@sha256:91acba91b842bec0bf7ea6f5e09c644c7ccad72c4996ed9616d861d1c7cd60d4 AS base
WORKDIR /app

FROM base AS manifests
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/worker/package.json apps/worker/
COPY packages/protocol/package.json packages/protocol/
COPY packages/deemix/package.json packages/deemix/
COPY packages/deezer-sdk/package.json packages/deezer-sdk/
# Corepack reads the exact pnpm version and integrity from package.json.
RUN corepack enable && pnpm --version

FROM manifests AS build
ENV TURBO_TELEMETRY_DISABLED=1 DO_NOT_TRACK=1
RUN pnpm install --frozen-lockfile
COPY turbo.json ./
COPY apps ./apps
COPY packages ./packages
RUN pnpm exec turbo run build --filter=@deemix-worker/worker

FROM manifests AS production
# The hoisted linker also installs the CLI-only Commander version from the lockfile.
RUN pnpm --filter @deemix-worker/worker... install --prod --frozen-lockfile --config.node-linker=isolated

FROM base AS worker
ENV NODE_ENV=production WORKER_DATA_DIR=/data WORKER_PORT=6595
RUN install -d -o node -g node -m 0700 /data
# Preserve the virtual store, workspace links and package-local dependencies.
COPY --from=production /app/node_modules ./node_modules
COPY --from=production /app/apps ./apps
COPY --from=production /app/packages ./packages
COPY --from=build /app/apps/worker/dist ./apps/worker/dist
COPY --from=build /app/packages/protocol/dist ./packages/protocol/dist
COPY --from=build /app/packages/deemix/dist ./packages/deemix/dist
COPY --from=build /app/packages/deezer-sdk/dist ./packages/deezer-sdk/dist
COPY LICENSE.txt README.md ./
COPY docker/worker.mjs ./docker/
USER node
EXPOSE 6595
HEALTHCHECK --interval=5s --timeout=4s --start-period=5s --retries=3 CMD ["node", "docker/worker.mjs", "health"]
CMD ["node", "docker/worker.mjs"]
