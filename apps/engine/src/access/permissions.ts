/**
 * Permissões granulares do console e da API (seção 5.1): leitura e escrita por recurso. O owner do
 * silo pode tudo em todos os workspaces; membros e chaves de API só o que receberam, no workspace
 * deles. Escrita inclui leitura. Toda checagem acontece no service (rotas, MCP e assistente de IA
 * passam pelo mesmo caminho).
 */
import { z } from 'zod';

export const RESOURCES = [
  'contacts',
  'lists',
  'templates',
  'broadcasts',
  'automations',
  'transactional',
  'webhooks',
  'analytics',
  'settings',
] as const;
export type Resource = (typeof RESOURCES)[number];
export type Permission = `${Resource}.${'read' | 'write'}`;

export const ALL_PERMISSIONS: readonly Permission[] = RESOURCES.flatMap((resource) => [
  `${resource}.read` as const,
  `${resource}.write` as const,
]);

export const permissionSchema = z.enum(ALL_PERMISSIONS as [Permission, ...Permission[]]);
export const permissionListSchema = z
  .array(permissionSchema)
  .max(ALL_PERMISSIONS.length)
  .transform((list) => [...new Set(list)].sort());

export interface UserActor {
  kind: 'user';
  userId: string;
  email: string;
  name: string;
  role: 'owner' | 'member';
  /** Workspace da requisição (nulo nas rotas que não são de um workspace). */
  workspaceId: string | null;
  permissions: ReadonlySet<Permission>;
  ip: string | null;
  /** Suporte da plataforma agindo em nome do cliente (impersonação), com o motivo. */
  impersonator: string | null;
  /** Canal de IA que agiu em nome do usuário ("MCP (Claude)", "Argos IA"); vai para o audit log. */
  via?: string | null;
}

export interface ApiKeyActor {
  kind: 'api_key';
  keyId: string;
  name: string;
  workspaceId: string;
  permissions: ReadonlySet<Permission>;
  ip: string | null;
  /** Canal de IA que usou a chave ("MCP (Cursor)"); vai para o audit log. */
  via?: string | null;
}

export interface SystemActor {
  kind: 'system';
  label: string;
  workspaceId: string | null;
}

/** Visitante de uma página pública (formulário, central de preferências). */
export interface PublicActor {
  kind: 'public';
  label: string;
  workspaceId: string;
  ip: string | null;
}

export type Actor = UserActor | ApiKeyActor | SystemActor | PublicActor;

export function systemActor(label: string, workspaceId: string | null = null): SystemActor {
  return { kind: 'system', label, workspaceId };
}

export function readOf(permission: Permission): Permission {
  return permission.replace(/\.write$/, '.read') as Permission;
}

/** Escrita implica leitura; sistema pode tudo; visitante público, nada (os fluxos públicos têm regra própria). */
export function can(actor: Actor, permission: Permission): boolean {
  if (actor.kind === 'system') return true;
  if (actor.kind === 'public') return false;
  if (actor.kind === 'user' && actor.role === 'owner') return true;
  if (actor.permissions.has(permission)) return true;
  return permission.endsWith('.read') && actor.permissions.has(permission.replace(/\.read$/, '.write') as Permission);
}

export function actorLabel(actor: Actor): string {
  switch (actor.kind) {
    case 'user':
      return actor.via ? `${actor.email} via ${actor.via}` : actor.email;
    case 'api_key':
      return actor.via ? `chave de API "${actor.name}" via ${actor.via}` : `chave de API "${actor.name}"`;
    default:
      return actor.label;
  }
}

/** Permissões efetivas para mostrar no console. */
export function effectivePermissions(actor: Actor): Permission[] {
  return ALL_PERMISSIONS.filter((permission) => can(actor, permission));
}
