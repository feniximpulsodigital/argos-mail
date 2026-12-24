/** Leitura da caixa do Mailpit de dev (API REST v1), onde caem todos os emails em desenvolvimento. */
import { MAILPIT_URL } from './settings.ts';

interface SearchResult {
  messages: { ID: string }[];
}

interface Message {
  Subject: string;
  Text: string;
  HTML: string;
}

/** Espera chegar um email para `to` e devolve o mais recente. */
export async function waitForEmail(to: string, timeoutMs = 60_000): Promise<Message> {
  const deadline = Date.now() + timeoutMs;
  const query = encodeURIComponent(`to:"${to}"`);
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
