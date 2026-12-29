# syntax=docker/dockerfile:1.7
# Server image: the API and the worker (Kamal runs it in two roles with
# different commands). Build context is the repository root.

FROM node:24-slim AS build
WORKDIR /repo
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=1
RUN corepack enable
# Manifests first, so dependency installs are cached until a lockfile changes.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json turbo.json ./
COPY apps/api/package.json apps/api/
COPY apps/worker/package.json apps/worker/
COPY apps/web/package.json apps/web/
COPY packages/db/package.json packages/db/
COPY packages/log/package.json packages/log/
COPY packages/schemas/package.json packages/schemas/
COPY packages/ui/package.json packages/ui/
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile --filter "@c2b/api..." --filter "@c2b/worker..."
COPY packages/db packages/db
COPY packages/log packages/log
COPY packages/schemas packages/schemas
COPY apps/api apps/api
COPY apps/worker apps/worker
RUN pnpm --filter "@c2b/api..." --filter "@c2b/worker..." build
# Self-contained copies with production dependencies only.
RUN pnpm --filter @c2b/api deploy --prod --legacy /out/api \
 && pnpm --filter @c2b/worker deploy --prod --legacy /out/worker

FROM node:24-slim
# Makes PDFs of proposals and invoices; the fonts are for names in Indian scripts.
RUN apt-get update && apt-get install -y --no-install-recommends chromium fonts-noto-core && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production \
    CHROMIUM_PATH=/usr/bin/chromium \
    # argon2 runs on libuv's pool; 8 threads keeps sign-in bursts from queueing.
    UV_THREADPOOL_SIZE=8
WORKDIR /app
COPY --from=build --chown=node:node /out/api ./api
COPY --from=build --chown=node:node /out/worker ./worker
USER node
EXPOSE 4000
CMD ["node", "--import", "./api/dist/instrument.js", "api/dist/main.js"]
