FROM node:22-alpine AS build
WORKDIR /app
RUN corepack enable
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml tsconfig.base.json ./
COPY shared/package.json shared/
COPY server/package.json server/
COPY client/package.json client/
COPY cli/package.json cli/
COPY packages/ ./packages/
RUN pnpm install --frozen-lockfile --filter @instantdev/shared --filter @instantdev/server --filter @instantdev/cli
COPY shared/ shared/
COPY server/ server/
COPY cli/ cli/
RUN pnpm --filter @instantdev/shared build && pnpm --filter @instantdev/server build && pnpm --filter @instantdev/cli build
RUN pnpm --filter @instantdev/server --prod --legacy deploy /prod/server

FROM node:22-alpine AS runtime
WORKDIR /app
RUN addgroup -S instantdev && adduser -S instantdev -G instantdev
COPY --from=build /prod/server ./
COPY --from=build /app/cli/dist/instantdev.mjs ./cli-dist/instantdev.mjs
USER instantdev
EXPOSE 4000
CMD ["node", "dist/server.js"]
