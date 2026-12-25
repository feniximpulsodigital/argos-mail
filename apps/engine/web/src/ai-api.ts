/** Tipos da IA (configuração, conexões MCP, conversas do assistente), em snake_case como a API. */
import type { Permission } from './api.ts';

export type AiProviderId = 'anthropic' | 'openai' | 'gemini' | 'openai_compatible';

export interface AiSettings {
  plan_enabled: boolean;
  enabled: boolean;
  provider: AiProviderId | null;
  model: string | null;
  has_key: boolean;
  key_hint: string | null;
  base_url: string | null;
  providers: { id: AiProviderId; enabled: boolean; suggested_model: string | null }[];
  mcp: { url: string; resource_metadata: string };
}

export interface AiModels {
  provider: AiProviderId;
  suggested: string | null;
  models: { id: string; name: string }[];
}

export interface AiConnection {
  id: string;
  client_name: string;
  permissions: Permission[];
  created_at: string;
  last_used_at: string | null;
}

export type NeutralBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_call'; id: string; name: string; input: unknown }
  | { type: 'tool_result'; tool_call_id: string; name: string; content: string; is_error: boolean }
  | { type: 'confirmation'; confirmation_id: string; action: string; summary: string; expires_at: string }
  | { type: 'notice'; kind: 'refusal' | 'truncated' | 'error' | 'limit'; text: string };

export interface AiMessage {
  id: string;
  role: 'user' | 'assistant' | 'tool';
  content: NeutralBlock[];
  created_at: string;
}

export interface AiCard {
  id: string;
  action: string;
  summary: string;
  expires_at: string;
  state: 'pending' | 'confirmed' | 'rejected' | 'failed' | 'expired';
  error: string | null;
}

export interface AiConversationSummary {
  id: string;
  title: string;
  updated_at: string;
}

export interface AiConversation {
  id: string;
  title: string;
  messages: AiMessage[];
  confirmations: AiCard[];
}

export interface ConsentInfo {
  client: { client_id: string; name: string; redirect_host: string };
  requested_permissions: Permission[];
  workspaces: { id: string; name: string; permissions: Permission[] }[];
}

/** Página para onde voltar depois do login (só caminhos do próprio console). */
const RETURN_KEY = 'argos.returnTo';

export function rememberReturnTo(path: string): void {
  try {
    window.sessionStorage.setItem(RETURN_KEY, path);
  } catch {
    // sem sessionStorage: depois do login a pessoa abre o link de novo
  }
}

export function takeReturnTo(): string | null {
  try {
    const value = window.sessionStorage.getItem(RETURN_KEY);
    window.sessionStorage.removeItem(RETURN_KEY);
    return value?.startsWith('/') && !value.startsWith('//') ? value : null;
  } catch {
    return null;
  }
}
