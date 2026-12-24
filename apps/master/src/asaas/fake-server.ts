/**
 * Asaas fake num servidor HTTP local, para desenvolvimento e E2E (nunca entra no build de produção).
 * A API fica em `<url>/v3`, a fatura simulada em `<url>/i/<id>` e os webhooks são entregues de forma
 * assíncrona, como no Asaas de verdade.
 *
 *   pnpm --filter @argos/master asaas:fake      # http://localhost:4900, chave $aact_hmlg_fake-local
 */
/* eslint-disable no-console -- ferramenta de desenvolvimento: o console é a interface dela */
import { createServer, type Server } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { systemClock, type Clock } from '@argos/shared/dates';
import { FakeAsaas } from './fake.ts';

export const DEFAULT_FAKE_ASAAS_KEY = '$aact_hmlg_fake-local';

export interface FakeAsaasServer {
  url: string;
  fake: FakeAsaas;
  close(): Promise<void>;
}

export async function startFakeAsaasServer(
  options: { port?: number; apiKey?: string; clock?: Clock; host?: string } = {},
): Promise<FakeAsaasServer> {
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 4900;
  const url = `http://${host === '0.0.0.0' ? 'localhost' : host}:${String(port)}`;
  const fake = new FakeAsaas({
    publicBaseUrl: url,
    apiKey: options.apiKey ?? DEFAULT_FAKE_ASAAS_KEY,
    clock: options.clock ?? systemClock,
    // Entrega assíncrona: a resposta da API sai antes do webhook, como no Asaas real. Falhas de
    // entrega só aparecem no log deste processo (o fake local não penaliza a fila).
    deliver: (target, body, headers) => {
      setTimeout(() => {
        fetch(target, { method: 'POST', body, headers })
          .then((response) => {
            if (response.status !== 200) console.warn(`webhook ${target} respondeu ${String(response.status)}`);
          })
          .catch((error: unknown) => {
            console.warn(`webhook ${target} falhou: ${error instanceof Error ? error.message : 'erro'}`);
          });
      }, 50);
      return Promise.resolve(200);
    },
  });

  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const headers = new Headers();
      for (const [key, value] of Object.entries(request.headers)) {
        if (typeof value === 'string') headers.set(key, value);
      }
      const target = new URL(request.url ?? '/', url);
      if (target.pathname === '/health') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end('{"ok":true}');
        return;
      }
      const raw = Buffer.concat(chunks).toString('utf8');
      // O formulário da fatura simulada chega como form-urlencoded; a API, como JSON.
      fake
        .handle((request.method ?? 'GET').toUpperCase(), target, raw, headers)
        .then(async (result) => {
          response.writeHead(result.status, Object.fromEntries(result.headers.entries()));
          response.end(Buffer.from(await result.arrayBuffer()));
        })
        .catch((error: unknown) => {
          response.writeHead(500, { 'content-type': 'text/plain' });
          response.end(error instanceof Error ? error.message : 'erro');
        });
    });
  });
  await new Promise<void>((resolve) => server.listen(port, host, resolve));
  return {
    url,
    fake,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        });
      }),
  };
}

/** Executado direto (`node fake-server.ts`)? No Windows, a letra do disco pode vir em outra caixa. */
function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  const normalize = (file: string) => {
    const resolved = path.resolve(file);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return normalize(entry) === normalize(fileURLToPath(import.meta.url));
}

if (isEntryPoint()) {
  const port = Number.parseInt(process.env['ASAAS_FAKE_PORT'] ?? '4900', 10);
  const apiKey = process.env['ASAAS_FAKE_API_KEY'] ?? DEFAULT_FAKE_ASAAS_KEY;
  const started = await startFakeAsaasServer({ port, apiKey, host: '0.0.0.0' });
  console.log(`Asaas fake em ${started.url}/v3 (chave ${apiKey}). Fatura simulada: ${started.url}/i/<id>`);
}
