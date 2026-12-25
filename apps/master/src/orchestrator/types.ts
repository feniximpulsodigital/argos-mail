/**
 * Orquestrador de silos (ADR-0004): tudo que o master faz com containers passa por esta interface.
 * `EasypanelOrchestrator` em produção, `DockerLocalOrchestrator` em dev e testes.
 *
 * Todas as operações `ensure*` são idempotentes: criam o que falta e atualizam o que já existe, para
 * que um provisionamento interrompido possa ser reexecutado do passo que falhou.
 */
import type { ServerCapacity, SiloResources } from '../db/schema.ts';

export const ENGINE_PUBLIC_PORT = 3000;
export const ENGINE_INTERNAL_PORT = 3001;
export const SILO_DATABASE_NAME = 'argos_engine';
export const SILO_DATABASE_USER = 'argos';
export const SILO_POSTGRES_IMAGE = 'postgres:18-alpine';

export interface SiloSpec {
  /** Subdomínio do cliente. */
  slug: string;
  /** Nome do projeto no orquestrador: `t-<slug>`. */
  projectName: string;
  engineImage: string;
  /** Host público do console: `<slug>.argosmail.com.br` (ou `<slug>.localhost` em dev). */
  publicHost: string;
  resources: SiloResources;
  databasePassword: string;
  /** Variáveis do engine, exceto `DATABASE_URL`, que o orquestrador monta. */
  engineEnv: Record<string, string>;
}

export interface Orchestrator {
  readonly kind: 'easypanel' | 'docker_local';
  ensureProject(spec: SiloSpec): Promise<void>;
  ensureDatabase(spec: SiloSpec): Promise<void>;
  /** URL de conexão do Postgres do silo vista de dentro da rede do silo (cálculo puro). */
  databaseUrl(spec: SiloSpec): string;
  /** Cria ou atualiza o engine com `DATABASE_URL` = `databaseUrl(spec)`. */
  ensureEngine(spec: SiloSpec): Promise<void>;
  /** Liga o domínio público ao engine e devolve a URL pública. */
  ensureDomain(spec: SiloSpec): Promise<{ publicUrl: string }>;
  /**
   * Domínio próprio do console (CNAME do cliente para o subdomínio do silo): liga o host ao engine,
   * com certificado próprio. `null` desliga. Um por silo.
   */
  setCustomDomain(projectName: string, host: string | null): Promise<void>;
  /** URL pela qual o master alcança a API interna do engine. */
  internalUrl(spec: SiloSpec): Promise<string>;
  startEngine(projectName: string): Promise<void>;
  stopEngine(projectName: string): Promise<void>;
  restartEngine(projectName: string): Promise<void>;
  updateEngineImage(projectName: string, image: string): Promise<void>;
  /** Dispara agora o backup agendado do banco do silo ("forçar backup"). */
  runBackup(projectName: string): Promise<void>;
  /** Remove o projeto inteiro (containers, rede e volumes). */
  destroy(projectName: string): Promise<void>;
  capacity(): Promise<ServerCapacity>;
}

export class OrchestratorError extends Error {
  override readonly name = 'OrchestratorError';
}

/** Linha `.env` (formato aceito pelo Easypanel); valores com espaço ou aspas vão entre aspas. */
export function toDotEnv(env: Record<string, string>): string {
  return Object.entries(env)
    .map(([key, value]) => (/^[\w@%+=:,./-]*$/.test(value) ? `${key}=${value}` : `${key}=${JSON.stringify(value)}`))
    .join('\n');
}

export function projectNameFor(slug: string): string {
  return `t-${slug}`;
}
