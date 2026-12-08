# Builds the admin console and serves it, plus the API proxy, with Caddy.
# Build from the repository root: docker build -f apps/admin/Dockerfile .
FROM node:22-alpine AS build
RUN corepack enable
WORKDIR /repo
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/admin/package.json apps/admin/
RUN pnpm install --frozen-lockfile --filter @tc/admin...
COPY packages/shared packages/shared
COPY apps/admin apps/admin
RUN pnpm --filter @tc/shared build && pnpm --filter @tc/admin build

FROM caddy:2-alpine
COPY deploy/Caddyfile /etc/caddy/Caddyfile
COPY --from=build /repo/apps/admin/dist /srv/app
