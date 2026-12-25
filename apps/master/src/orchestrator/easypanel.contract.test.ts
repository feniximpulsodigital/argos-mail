/**
 * Teste de contrato do EasypanelOrchestrator (critério de aceite da Fase 2): cada requisição que o
 * adaptador gera é conferida contra o openapi.json versionado em infra/easypanel/ — a operação e o
 * método existem, os parâmetros obrigatórios estão presentes e o corpo valida no schema da operação.
 */
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { beforeEach, describe, expect, it } from 'vitest';
import { EasypanelOrchestrator } from './easypanel.ts';
import type { SiloSpec } from './types.ts';

interface OpenApiOperation {
  parameters?: { name: string; in: string; required?: boolean }[];
  requestBody?: { content?: Record<string, { schema?: unknown }> };
}
interface OpenApiSpec {
  paths: Record<string, Partial<Record<'get' | 'post', OpenApiOperation>>>;
}

const spec = JSON.parse(
  readFileSync(new URL('../../../../infra/easypanel/openapi.json', import.meta.url), 'utf8'),
) as OpenApiSpec;

// unicodeRegExp: false porque alguns patterns do Easypanel (ex.: `[\w-/.]`) não são válidos com a flag `u`.
const ajv = new Ajv2020({ strict: false, allErrors: true, unicodeRegExp: false });
ajv.addSchema(spec, 'easypanel');

interface Captured {
  method: string;
  operation: string;
  query: URLSearchParams;
  body: unknown;
  authorization: string | null;
}

function pointer(...parts: string[]): string {
  return parts.map((part) => part.replaceAll('~', '~0').replaceAll('/', '~1')).join('/');
}

function assertMatchesSpec(request: Captured): void {
  const pathItem = spec.paths[`/${request.operation}`];
  expect(pathItem, `operação /${request.operation} não existe na especificação`).toBeDefined();
  const method = request.method.toLowerCase() as 'get' | 'post';
  const operation = pathItem?.[method];
  expect(operation, `${request.method} /${request.operation} não existe na especificação`).toBeDefined();

  for (const parameter of operation?.parameters ?? []) {
    if (parameter.in === 'query' && parameter.required) {
      expect(request.query.has(parameter.name), `${request.operation}: falta o parâmetro ${parameter.name}`).toBe(true);
    }
  }
  if (method === 'post') {
    const ref = `easypanel#/${pointer('paths', `/${request.operation}`, 'post', 'requestBody', 'content', 'application/json', 'schema')}`;
    const validate = ajv.compile({ $ref: ref });
    const ok = validate(request.body);
    expect(ok, `${request.operation}: ${ajv.errorsText(validate.errors)}`).toBe(true);
  }
  expect(request.authorization).toBe('Bearer token-de-teste');
}

const SPEC: SiloSpec = {
  slug: 'acme',
  projectName: 't-acme',
  engineImage: 'ghcr.io/feniximpulsodigital/argos-engine:0.2.0',
  publicHost: 'acme.argosmail.com.br',
  resources: { engine: { cpu: 1, memory_mb: 1024 }, database: { cpu: 0.5, memory_mb: 512 } },
  databasePassword: 'senha com espaço & símbolos',
  engineEnv: { NODE_ENV: 'production', INTERNAL_API_SECRETS: 'x'.repeat(43), TENANT_SLUG: 'acme' },
};

let captured: Captured[];
/** Recursos que o "Easypanel" de mentira já tem (inspect → 200); o resto responde 404. */
let existing: Set<string>;
/** Domínios que o `listDomains` devolve. */
let domainsList: unknown[] = [];
let backupsList: unknown[] = [];

function fakeFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  const operation = url.pathname.replace(/^\/api\//, '');
  const headers = new Headers(init?.headers);
  const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
  captured.push({
    method: init?.method ?? 'GET',
    operation,
    query: url.searchParams,
    body,
    authorization: headers.get('authorization'),
  });
  if (operation.startsWith('inspect')) {
    return Promise.resolve(new Response('{}', { status: existing.has(operation) ? 200 : 404 }));
  }
  if (operation === 'listDomains') return Promise.resolve(Response.json(domainsList));
  if (operation === 'listDatabaseBackups') return Promise.resolve(Response.json(backupsList));
  if (operation === 'getLegacyMonitorSystemStats') {
    return Promise.resolve(
      Response.json({
        memInfo: { usedMemPercentage: 41.5, totalMemMb: 16_000 },
        diskInfo: { usedPercentage: '63' },
        cpuInfo: {},
      }),
    );
  }
  return Promise.resolve(Response.json({}));
}

function orchestrator(options: { backup?: boolean } = {}) {
  return new EasypanelOrchestrator({
    apiUrl: 'https://painel.exemplo.com/api/',
    token: 'token-de-teste',
    backupStorageProviderId: options.backup ? 'storage-1' : null,
    registry: { username: 'argos', password: 'ghcr-token' },
    fetch: fakeFetch,
  });
}

beforeEach(() => {
  backupsList = [];
  captured = [];
  existing = new Set();
  domainsList = [];
});

describe('EasypanelOrchestrator × openapi.json', () => {
  it('domínio próprio do console: cria, troca (apaga e cria) e remove com requisições válidas', async () => {
    const easypanel = orchestrator();
    await easypanel.setCustomDomain('t-acme', 'mail.acme.com.br');
    expect(captured.map((r) => r.operation)).toEqual(['listDomains', 'createDomain']);
    expect(captured[1]?.body).toMatchObject({ id: 't-acme-console', host: 'mail.acme.com.br', https: true });

    captured = [];
    domainsList = [{ id: 't-acme-console', host: 'mail.acme.com.br' }];
    await easypanel.setCustomDomain('t-acme', 'mail.acme.com.br');
    expect(captured.map((r) => r.operation)).toEqual(['listDomains']);

    captured = [];
    await easypanel.setCustomDomain('t-acme', 'painel.acme.com.br');
    expect(captured.map((r) => r.operation)).toEqual(['listDomains', 'deleteDomain', 'createDomain']);

    captured = [];
    await easypanel.setCustomDomain('t-acme', null);
    expect(captured.map((r) => r.operation)).toEqual(['listDomains', 'deleteDomain']);
    expect(captured[1]?.body).toEqual({ id: 't-acme-console' });
    for (const request of captured) assertMatchesSpec(request);
  });

  it('provisiona um silo do zero com requisições válidas', async () => {
    const easypanel = orchestrator({ backup: true });
    await easypanel.ensureProject(SPEC);
    await easypanel.ensureDatabase(SPEC);
    await easypanel.ensureEngine(SPEC);
    const { publicUrl } = await easypanel.ensureDomain(SPEC);

    expect(captured.map((r) => r.operation)).toEqual([
      'inspectProject',
      'createProject',
      'inspectPostgresService',
      'createPostgresService',
      'createDatabaseBackup',
      'inspectAppService',
      'createAppService',
      'deployAppService',
      'listDomains',
      'createDomain',
    ]);
    for (const request of captured) assertMatchesSpec(request);

    expect(publicUrl).toBe('https://acme.argosmail.com.br');
    expect(easypanel.databaseUrl(SPEC)).toBe(
      `postgres://argos:${encodeURIComponent(SPEC.databasePassword)}@t-acme_db:5432/argos_engine`,
    );
    const postgres = captured.find((r) => r.operation === 'createPostgresService')?.body as Record<string, unknown>;
    expect(postgres['image']).toBe('postgres:18-alpine');
    const app = captured.find((r) => r.operation === 'createAppService')?.body as { env: string };
    expect(app.env).toContain('DATABASE_URL=postgres://argos:');
    expect(app.env).toContain('TENANT_SLUG=acme');
  });

  it('reexecutar com tudo criado atualiza em vez de duplicar', async () => {
    existing = new Set(['inspectProject', 'inspectPostgresService', 'inspectAppService']);
    const easypanel = orchestrator({ backup: true });
    await easypanel.ensureProject(SPEC);
    await easypanel.ensureDatabase(SPEC);
    await easypanel.ensureEngine(SPEC);

    const operations = captured.map((r) => r.operation);
    expect(operations).not.toContain('createProject');
    expect(operations).not.toContain('createPostgresService');
    expect(operations).not.toContain('createDatabaseBackup');
    expect(operations).not.toContain('createAppService');
    expect(operations).toEqual(
      expect.arrayContaining(['updatePostgresResources', 'updateAppSourceImage', 'updateAppEnv', 'updateAppResources']),
    );
    for (const request of captured) assertMatchesSpec(request);
  });

  it('forçar backup executa o backup agendado do banco do silo', async () => {
    const easypanel = orchestrator();
    await expect(easypanel.runBackup('t-acme')).rejects.toThrow('não tem backup agendado');
    backupsList = [{ id: 'bkp-7', enabled: true }];
    await easypanel.runBackup('t-acme');
    for (const request of captured) assertMatchesSpec(request);
    const list = captured.find((r) => r.operation === 'listDatabaseBackups');
    expect(list?.query.get('projectName')).toBe('t-acme');
    expect(captured.at(-1)).toMatchObject({ operation: 'runDatabaseBackup', body: { id: 'bkp-7' } });
  });

  it('operações de ciclo de vida e capacidade também seguem o contrato', async () => {
    existing = new Set(['inspectProject']);
    const easypanel = orchestrator();
    await easypanel.startEngine('t-acme');
    await easypanel.stopEngine('t-acme');
    await easypanel.restartEngine('t-acme');
    await easypanel.updateEngineImage('t-acme', 'ghcr.io/feniximpulsodigital/argos-engine:0.3.0');
    await easypanel.destroy('t-acme');
    const capacity = await easypanel.capacity();

    for (const request of captured) assertMatchesSpec(request);
    expect(captured.map((r) => r.operation)).toContain('destroyProject');
    expect(capacity).toMatchObject({ memoryUsedPct: 41.5, diskUsedPct: 63, cpuUsedPct: null, memoryTotalMb: 16_000 });
  });

  it('o teste de contrato pega um corpo fora do schema', () => {
    expect(() => {
      assertMatchesSpec({
        method: 'POST',
        operation: 'createProject',
        query: new URLSearchParams(),
        body: { name: 'Nome Inválido!' },
        authorization: 'Bearer token-de-teste',
      });
    }).toThrow();
  });

  it('erro HTTP do Easypanel vira OrchestratorError com a operação', async () => {
    const easypanel = new EasypanelOrchestrator({
      apiUrl: 'https://painel.exemplo.com/api',
      token: 't',
      fetch: () => Promise.resolve(new Response('quota exceeded', { status: 500 })),
    });
    await expect(easypanel.startEngine('t-acme')).rejects.toThrow(/startAppService.*500/);
  });
});
