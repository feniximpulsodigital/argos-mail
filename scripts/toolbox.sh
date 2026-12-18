#!/usr/bin/env bash
# Roda um comando num container node:26 com uma cópia sincronizada do repositório.
#
#   scripts/toolbox.sh pnpm install
#   scripts/toolbox.sh pnpm verify
#
# O código-fonte do host é montado em /src (somente as mudanças são copiadas para /work,
# que fica num volume Docker com node_modules próprios de Linux). Depois do comando, o
# lockfile, os package.json (alterados por `pnpm add`) e as migrations geradas voltam para o host. Use enquanto o host não tiver Node 26.
set -euo pipefail
export MSYS_NO_PATHCONV=1

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if command -v cygpath >/dev/null 2>&1; then ROOT_HOST="$(cygpath -m "$ROOT")"; else ROOT_HOST="$ROOT"; fi

IMAGE="argos-toolbox:node26"
NAME="argos-toolbox"

if [ "${1:-}" = "--rebuild" ]; then
  shift
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  docker image rm "$IMAGE" >/dev/null 2>&1 || true
fi

if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
  docker build -q -t "$IMAGE" "$ROOT_HOST/infra/toolbox" >/dev/null
fi

if [ "$(docker inspect -f '{{.State.Running}}' "$NAME" 2>/dev/null || true)" != "true" ]; then
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  docker run -d --name "$NAME" \
    -v "$ROOT_HOST":/src \
    -v argos-toolbox-work:/work \
    -v argos-toolbox-pnpm:/pnpm \
    -v /var/run/docker.sock:/var/run/docker.sock \
    --add-host host.docker.internal:host-gateway \
    -e TESTCONTAINERS_HOST_OVERRIDE=host.docker.internal \
    -e CI="${CI:-}" \
    "$IMAGE" sleep infinity >/dev/null
fi

docker exec "$NAME" rsync -a --delete \
  --exclude node_modules --exclude .turbo --exclude dist --exclude .astro \
  --exclude coverage --exclude playwright-report --exclude test-results \
  /src/ /work/

set +e
docker exec -w /work "$NAME" bash -c "$*"
STATUS=$?
set -e

# Arquivos gerados dentro do container que precisam voltar para o host.
docker exec -w /work "$NAME" bash -c '
  for f in pnpm-lock.yaml pnpm-workspace.yaml package.json apps/*/package.json packages/*/package.json tools/*/package.json; do
    [ -f "$f" ] && { cmp -s "$f" "/src/$f" || cp "$f" "/src/$f"; }
  done
  for d in apps/*/drizzle; do [ -d "$d" ] && rsync -a "$d/" "/src/$d/"; done
  true'

exit $STATUS
