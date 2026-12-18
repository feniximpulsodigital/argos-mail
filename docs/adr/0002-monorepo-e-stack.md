# ADR-0002 — Monorepo e stack

- **Status:** Aceito (2026-12-18)
- **Data:** 2026-12-18
- **Decisores:** dono da plataforma; Claude (proposta)

## Contexto

Três aplicações (site, master, engine) compartilham tipos, schemas, o contrato da API interna, a
renderização de email e componentes de interface. A seção 2 da especificação define a stack padrão.

## Decisão

- **Monorepo** com pnpm workspaces + Turborepo; TypeScript estrito em todos os pacotes; ESM.
- **Runtime:** Node.js 26 (LTS ativa desde outubro/2026), a mesma versão em dev, CI e imagens Docker. Na aprovação do plano constava Node 24 por engano meu: em dezembro/2026 o 24 já está em manutenção.
- **Backend:** Fastify; Zod para validação, com o OpenAPI gerado a partir dos schemas; pino para logs.
- **Frontend (master e console do engine):** React + Vite + TanStack Router/Query + shadcn/ui + Tailwind;
  i18n com pt-BR primeiro. Cada app serve a sua SPA pelo próprio Fastify em produção (uma imagem por app).
- **Site de vendas:** Astro, estático, **sem `sharp`** (ver ADR-0008).
- **Email:** mjml, liquidjs; envio pelo AWS SDK v3 (ADR-0009). `nodemailer` só no fake de dev (Mailpit).
- **Qualidade:** ESLint (flat config, typescript-eslint `strictTypeChecked`) + Prettier; Vitest;
  Testcontainers para PostgreSQL real; Playwright para E2E.
- **Engine em um processo:** API e workers rodam no mesmo processo por padrão (`ENGINE_ROLE=all`) para
  economizar memória por silo; `api` e `worker` podem ser separados se um cliente precisar.
- **Pacotes:** `apps/{site,master,engine}`, `packages/{shared,email,ui,config}`, `infra/`, `docs/`.

## Consequências

- Um único `pnpm verify` valida tudo; o Turborepo faz cache por pacote.
- A máquina de desenvolvimento precisa de Node 26 e Docker. Enquanto o Node 26 não estiver instalado no host, `scripts/toolbox.sh` roda os comandos num container `node:26`.

## Alternativas consideradas

- **Biome no lugar de ESLint + Prettier:** mais rápido, mas as regras com tipo do typescript-eslint
  (`no-floating-promises`, `no-misused-promises`) são importantes para "sem erros".
- **Next.js para master/console:** desnecessário (não há SEO no console) e mais pesado por silo.
- **Separar API e workers do engine em containers distintos por padrão:** dobra a memória por silo.
