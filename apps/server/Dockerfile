# Build from the repository root: docker build -f apps/server/Dockerfile .
FROM node:22-alpine AS build
RUN corepack enable
WORKDIR /repo
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/server/package.json apps/server/
COPY packages/widget/package.json packages/widget/
RUN pnpm install --frozen-lockfile --filter @tc/server... --filter @tc/widget...
COPY packages/shared packages/shared
COPY packages/widget packages/widget
COPY apps/server apps/server
RUN pnpm --filter @tc/shared build && pnpm --filter @tc/widget build && pnpm --filter @tc/server build \
 && pnpm --filter @tc/server deploy --prod --legacy /out \
 && cp -r apps/server/dist /out/dist \
 && mkdir -p /out/public && cp packages/widget/dist/widget.js /out/public/widget.js

FROM node:22-alpine
ENV NODE_ENV=production
ENV WIDGET_FILE=/app/public/widget.js
WORKDIR /app
COPY --from=build /out /app
USER node
EXPOSE 4000
CMD ["node", "dist/index.js"]
