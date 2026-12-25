import type { OutboundPolicy } from '../../security/outbound.ts';
import { checkOutboundUrl, safeFetch } from '../../security/outbound.ts';
import { AnthropicProvider } from './anthropic.ts';
import { GeminiProvider } from './gemini.ts';
import { OpenAICompatibleProvider, OpenAIProvider } from './openai.ts';
import type { AiProvider, AiProviderId } from './types.ts';

export interface ProviderConfig {
  provider: AiProviderId;
  apiKey: string;
  baseUrl: string | null;
}

/** Fábrica de provedores; os testes trocam por um provedor roteirizado. */
export type ProviderFactory = (config: ProviderConfig) => AiProvider;

export function defaultProviderFactory(policy: OutboundPolicy): ProviderFactory {
  return (config) => {
    switch (config.provider) {
      case 'anthropic':
        return new AnthropicProvider(config.apiKey);
      case 'openai':
        return new OpenAIProvider(config.apiKey);
      case 'gemini':
        return new GeminiProvider(config.apiKey);
      case 'openai_compatible': {
        if (!config.baseUrl) throw new Error('Provedor compatível sem URL base.');
        // A URL do cliente passa pela proteção SSRF na resolução do DNS a cada chamada.
        checkOutboundUrl(config.baseUrl, policy);
        return new OpenAICompatibleProvider(config.apiKey, { baseURL: config.baseUrl, fetch: safeFetch(policy) });
      }
    }
  };
}
