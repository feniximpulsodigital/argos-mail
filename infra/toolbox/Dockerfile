# Toolbox de desenvolvimento: Node 26 + pnpm + rsync. (O Node 26 não traz mais o corepack.)
# Usado por scripts/toolbox.sh quando o host não tem Node 26 instalado.
FROM node:26-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends rsync git ca-certificates \
  && rm -rf /var/lib/apt/lists/*

ENV \
    PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH

RUN npm install -g pnpm@12.30.1 && pnpm --version

WORKDIR /work
