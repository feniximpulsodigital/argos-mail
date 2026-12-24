import { createContext, useContext } from 'react';
import type { Permission, SessionInfo, SessionWorkspace } from './api.ts';

export interface ConsoleContextValue {
  session: SessionInfo;
  /** Workspace aberto agora (o console manda o id no cabeçalho de cada chamada `/v1`). */
  workspace: SessionWorkspace | null;
  selectWorkspace: (id: string) => void;
  can: (permission: Permission) => boolean;
  isOwner: boolean;
}

export const ConsoleContext = createContext<ConsoleContextValue | null>(null);

export function useConsole(): ConsoleContextValue {
  const value = useContext(ConsoleContext);
  if (!value) throw new Error('useConsole fora do layout do console');
  return value;
}

/** Escrita inclui leitura (mesma regra do servidor). */
export function hasPermission(granted: readonly Permission[], permission: Permission): boolean {
  if (granted.includes(permission)) return true;
  return permission.endsWith('.read') && granted.includes(permission.replace(/\.read$/, '.write') as Permission);
}

/** Chave de cache por workspace: trocar de workspace nunca mostra dados do anterior. */
export function useWorkspaceKey(...parts: unknown[]): unknown[] {
  const { workspace } = useConsole();
  return ['ws', workspace?.id ?? null, ...parts];
}

const STORAGE_KEY = 'argos.workspace';

export function storedWorkspace(): string | null {
  try {
    return window.localStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

export function storeWorkspace(id: string): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, id);
  } catch {
    // Navegação privada sem localStorage: segue só na memória.
  }
}
