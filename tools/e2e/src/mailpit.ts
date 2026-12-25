/** Leitura da caixa do Mailpit de dev (API REST v1), onde caem todos os emails em desenvolvimento. */
import { MAILPIT_URL } from './settings.ts';

interface SearchResult {
  messages: { ID: string }[];
}

interface Message {
  ID: string;
  Subject: string;
  Text: string;
  HTML: string;
}

/** Espera chegar um email para `to` (e, se dado, com esse trecho no assunto) e devolve o mais recente. */
export async function waitForEmail(
  to: string,
  options: { subject?: string; timeoutMs?: number } = {},
): Promise<Message> {
  const timeoutMs = options.timeoutMs ?? 60_000;
  const deadline = Date.now() + timeoutMs;
  const query = encodeURIComponent(`to:"${to}"${options.subject ? ` subject:"${options.subject}"` : ''}`);
  while (Date.now() < deadline) {
    const search = await fetch(`${MAILPIT_URL}/api/v1/search?query=${query}`);
    if (!search.ok) throw new Error(`Mailpit respondeu ${String(search.status)} na busca`);
    const { messages } = (await search.json()) as SearchResult;
    const latest = messages[0];
    if (latest) {
      const message = await fetch(`${MAILPIT_URL}/api/v1/message/${latest.ID}`);
      if (!message.ok) throw new Error(`Mailpit respondeu ${String(message.status)} ao abrir a mensagem`);
      return (await message.json()) as Message;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`nenhum email para ${to} chegou ao Mailpit em ${String(timeoutMs / 1000)} s`);
}

/** Cabeçalhos de uma mensagem (nome → valores), como o Mailpit recebeu. */
export async function emailHeaders(id: string): Promise<Record<string, string[]>> {
  const response = await fetch(`${MAILPIT_URL}/api/v1/message/${id}/headers`);
  if (!response.ok) throw new Error(`Mailpit respondeu ${String(response.status)} ao ler os cabeçalhos`);
  return (await response.json()) as Record<string, string[]>;
}
