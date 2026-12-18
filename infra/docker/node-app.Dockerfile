# syntax=docker/dockerfile:1
# Imagem de um app Node do monorepo (engine ou master), escolhido por build arg:
#   docker build -f infra/docker/node-app.Dockerfile --build-arg APP=engine -t argos-engine .
#   docker build -f infra/docker/node-app.Dockerfile --build-arg APP=master --build-arg PORT=4000 -t argos-master .
# A imagem final só tem o build e as dependências de produção (ADR-0008), roda como usuário
# sem privilégios e não contém segredos: tudo vem de variáveis de ambiente.

ARG NODE_IMAGE=node:26-bookworm-slim

FROM ${NODE_IMAGE} AS build
ARG APP
RUN test -n "$APP" || (echo "informe --build-arg APP=engine|master" && false)
RUN npm install -g pnpm@12.30.1
WORKDIR /repo
COPY . .
RUN pnpm install --frozen-lockfile
RUN pnpm turbo run build --filter=@argos/${APP}...
RUN pnpm --filter @argos/${APP} deploy --prod --legacy /out

FROM ${NODE_IMAGE} AS runtime
ARG APP
ARG VERSION=0.0.0-dev
ARG PORT=3000
ENV NODE_ENV=production \
    PORT=${PORT} \
    WEB_ROOT=/app/dist/web \
    ARGOS_VERSION=${VERSION}
WORKDIR /app
COPY --from=build --chown=node:node /out ./
USER node
EXPOSE ${PORT}
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "dist/server/main.js"]
