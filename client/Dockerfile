FROM node:22-alpine AS build
WORKDIR /app
RUN corepack enable
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml tsconfig.base.json ./
COPY shared/package.json shared/
COPY server/package.json server/
COPY client/package.json client/
COPY cli/package.json cli/
COPY packages/ ./packages/
RUN pnpm install --frozen-lockfile --filter @instantdev/shared --filter @instantdev/client
COPY shared/ shared/
COPY client/ client/
RUN pnpm --filter @instantdev/shared build && pnpm --filter @instantdev/client build

FROM nginx:1.27-alpine
COPY client/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/client/dist /usr/share/nginx/html
EXPOSE 8080
