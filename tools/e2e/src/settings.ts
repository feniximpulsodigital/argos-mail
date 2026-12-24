/**
 * Parâmetros do E2E. Ele roda contra o compose de dev (`pnpm dev:infra`): Postgres do master, Mailpit,
 * Traefik em :80 e o Docker local, onde o DockerLocalOrchestrator sobe o silo de verdade.
 */
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

/** Porta própria, para não brigar com um master de dev rodando na 4000. */
export const MASTER_PORT = 4100;
export const MASTER_URL = `http://localhost:${MASTER_PORT}`;

/** Banco descartável do master, recriado a cada execução no Postgres do compose. */
export const ADMIN_DATABASE_URL = 'postgres://argos:argos-dev@localhost:5432/postgres';
export const E2E_DATABASE = 'argos_master_e2e';
export const E2E_DATABASE_URL = `postgres://argos:argos-dev@localhost:5432/${E2E_DATABASE}`;

export const MAILPIT_URL = 'http://localhost:8025';

/** Asaas fake (`apps/master/src/asaas/fake-server.ts`): API em /v3 e fatura simulada em /i/<id>. */
export const FAKE_ASAAS_PORT = 4900;
export const FAKE_ASAAS_URL = `http://localhost:${FAKE_ASAAS_PORT}`;
export const FAKE_ASAAS_KEY = '$aact_hmlg_fake-local';

/** Site de vendas (build estático servido pelo `astro preview`). */
export const SITE_PORT = 4330;
export const SITE_URL = `http://localhost:${SITE_PORT}`;

export const OWNER = { email: 'dono-e2e@argos.test', name: 'Dono E2E', password: 'senha-do-dono-e2e-2026' };

/** Silos do E2E usam slugs com este prefixo; só eles são removidos na limpeza. */
export const SILO_SLUG_PREFIX = 'e2e-';
