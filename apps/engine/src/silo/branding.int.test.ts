/**
 * Marca própria, domínio próprio do console e "Configurar automaticamente" na Cloudflare, contra
 * PostgreSQL real. A API da Cloudflare é um `fetch` falso que guarda o que recebeu.
 */
import { InternalApiError } from '@argos/shared/internal-api';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { auditLog } from '../db/schema.ts';
import { bootstrapBody, startEngineHarness, type ConsoleClient, type EngineHarness } from '../testing/harness.ts';

interface CfCall {
  method: string;
  path: string;
  body: Record<string, unknown> | null;
  auth: string | null;
}

const cfCalls: CfCall[] = [];
/** Registros que a zona "já tem" (tipo + nome → conteúdo). */
const cfExisting: { type: string; name: string; content: string; priority?: number }[] = [];

function cloudflareFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  const auth = new Headers(init?.headers).get('authorization');
  const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null;
  cfCalls.push({ method: init?.method ?? 'GET', path: url.pathname + url.search, body, auth });
  if (auth !== 'Bearer token-cloudflare-valido-123456') {
    return Promise.resolve(
      Response.json({ success: false, errors: [{ code: 10000, message: 'Authentication error' }] }, { status: 403 }),
    );
  }
  const ok = (result: unknown) => Promise.resolve(Response.json({ success: true, errors: [], result }));
  if (url.pathname === '/client/v4/zones') {
    const name = url.searchParams.get('name');
    return ok(name === 'loja-exemplo.com.br' ? [{ id: 'zona-1', name, status: 'active' }] : []);
  }
  if (url.pathname === '/client/v4/zones/zona-1/dns_records' && (init?.method ?? 'GET') === 'GET') {
    const type = url.searchParams.get('type');
    const name = url.searchParams.get('name');
    return ok(
      cfExisting.filter((r) => r.type === type && r.name === name).map((r, i) => ({ id: `r${String(i)}`, ...r })),
    );
  }
  if (url.pathname === '/client/v4/zones/zona-1/dns_records') return ok({ id: 'novo', ...body });
  return Promise.resolve(
    Response.json({ success: false, errors: [{ code: 7003, message: 'no route' }] }, { status: 404 }),
  );
}

const domainCalls: (string | null)[] = [];
let failNext: InternalApiError | null = null;

let h: EngineHarness;
let owner: ConsoleClient;

beforeAll(async () => {
  h = await startEngineHarness({
    cloudflareFetch,
    consoleDomainRegistry: {
      setConsoleDomain: (domain) => {
        domainCalls.push(domain);
        if (failNext && domain !== null) {
          const error = failNext;
          failNext = null;
          return Promise.reject(error);
        }
        return Promise.resolve();
      },
    },
  });
  owner = await h.setupOwner();
}, 120_000);

afterAll(async () => {
  await h.close();
});

async function setFeatures(features: { white_label: boolean; custom_console_domain: boolean }) {
  const body = bootstrapBody();
  const response = await h.signed('PUT', '/internal/limits', {
    ...body.settings,
    features: { ...body.settings.features, ...features },
  });
  expect(response.statusCode, response.body).toBe(200);
}

describe('marca própria', () => {
  it('só com o recurso do plano; vale no console (público) e nas páginas públicas', async () => {
    const before = await h.publicApp.inject({ method: 'GET', url: '/console-api/brand' });
    expect(before.json<{ name: string; custom: boolean }>()).toMatchObject({ name: 'Argos Mail', custom: false });

    const denied = await owner.request({
      method: 'PUT',
      url: '/console-api/brand-settings',
      payload: { name: 'Loja Zuhl' },
    });
    expect(denied.statusCode).toBe(403);
    expect(denied.json<{ required_permission: string }>().required_permission).toBe('white_label');

    await setFeatures({ white_label: true, custom_console_domain: false });
    for (const payload of [{ primary_color: 'vermelho' }, { logo_url: 'http://cdn.loja.test/logo.png' }]) {
      expect((await owner.request({ method: 'PUT', url: '/console-api/brand-settings', payload })).statusCode).toBe(
        422,
      );
    }
    const saved = await owner.request({
      method: 'PUT',
      url: '/console-api/brand-settings',
      payload: { name: 'Loja Zuhl', logo_url: 'https://cdn.loja.test/logo.png', primary_color: '#AA0033' },
    });
    expect(saved.statusCode, saved.body).toBe(200);

    const brand = await h.publicApp.inject({ method: 'GET', url: '/console-api/brand' });
    expect(brand.json()).toEqual({
      name: 'Loja Zuhl',
      logo_url: 'https://cdn.loja.test/logo.png',
      primary_color: '#aa0033',
      accent_color: '#0ea5e9',
      custom: true,
    });
    expect(await h.services.branding.publicFrame()).toEqual({
      account: 'Loja Zuhl',
      brand: { logoUrl: 'https://cdn.loja.test/logo.png', color: '#aa0033' },
    });

    // Sem o recurso, volta a marca padrão (o que foi salvo fica guardado).
    await setFeatures({ white_label: false, custom_console_domain: false });
    const after = await h.publicApp.inject({ method: 'GET', url: '/console-api/brand' });
    expect(after.json<{ custom: boolean; name: string }>()).toMatchObject({ custom: false, name: 'Argos Mail' });
    const settings = await owner.request({ method: 'GET', url: '/console-api/brand-settings' });
    expect(settings.json<{ available: boolean; saved: { name: string } }>()).toMatchObject({
      available: false,
      saved: { name: 'Loja Zuhl' },
    });
  });
});

describe('domínio próprio do console', () => {
  it('confere o CNAME, liga pelo master e desliga ao remover', async () => {
    const denied = await owner.request({
      method: 'PUT',
      url: '/console-api/console-domain',
      payload: { domain: 'mail.loja.com.br' },
    });
    expect(denied.statusCode).toBe(403);
    await setFeatures({ white_label: false, custom_console_domain: true });

    const platform = await owner.request({
      method: 'PUT',
      url: '/console-api/console-domain',
      payload: { domain: 'outro.argos.test' },
    });
    expect(platform.statusCode).toBe(422);

    const pending = await owner.request({
      method: 'PUT',
      url: '/console-api/console-domain',
      payload: { domain: 'Mail.Loja.com.br' },
    });
    expect(pending.statusCode, pending.body).toBe(200);
    expect(pending.json()).toMatchObject({
      domain: 'mail.loja.com.br',
      status: 'pending',
      cname_target: 'cliente.argos.test',
    });
    expect(domainCalls).toEqual([]);

    h.resolver.cname.set('mail.loja.com.br', ['cliente.argos.test.']);
    failNext = new InternalApiError('falhou', 502);
    const retry = await owner.request({ method: 'POST', url: '/console-api/console-domain/checks' });
    expect(retry.json<{ status: string }>().status).toBe('pending');
    const active = await owner.request({ method: 'POST', url: '/console-api/console-domain/checks' });
    expect(active.json<{ status: string; error: string | null }>()).toMatchObject({ status: 'active', error: null });
    expect(domainCalls).toEqual(['mail.loja.com.br', 'mail.loja.com.br']);

    // Trocar de domínio desliga o anterior; outro cliente com o domínio → falha com o motivo.
    h.resolver.cname.set('painel.loja.com.br', ['cliente.argos.test']);
    failNext = new InternalApiError('conflito', 409);
    const taken = await owner.request({
      method: 'PUT',
      url: '/console-api/console-domain',
      payload: { domain: 'painel.loja.com.br' },
    });
    expect(taken.json<{ status: string; error: string }>()).toMatchObject({
      status: 'failed',
      error: 'Este domínio já está em uso por outra conta.',
    });
    expect(domainCalls.slice(2)).toEqual([null, 'painel.loja.com.br']);

    expect((await owner.request({ method: 'DELETE', url: '/console-api/console-domain' })).statusCode).toBe(204);
    const cleared = await owner.request({ method: 'GET', url: '/console-api/console-domain' });
    expect(cleared.json()).toMatchObject({ domain: null, status: null });
  });
});

describe('Cloudflare: configurar automaticamente', () => {
  it('cria o que falta, não mexe no que existe e nunca grava o token', async () => {
    const created = await owner.request({
      method: 'POST',
      url: '/v1/sending-domains',
      payload: { domain: 'loja-exemplo.com.br' },
    });
    expect(created.statusCode, created.body).toBe(201);
    const domain = created.json<{
      id: string;
      records: { purpose: string; type: string; name: string; value: string; priority?: number }[];
    }>();
    const dkim = domain.records.filter((r) => r.purpose === 'dkim');
    const mx = domain.records.find((r) => r.purpose === 'mail_from_mx');
    expect(dkim).toHaveLength(3);
    // Um DKIM já certo, um MX diferente no MAIL FROM e um DMARC do cliente.
    cfExisting.push({ type: 'CNAME', name: dkim[0]?.name ?? '', content: `${dkim[0]?.value ?? ''}.` });
    cfExisting.push({ type: 'MX', name: mx?.name ?? '', content: 'outro.servidor.test', priority: 10 });
    cfExisting.push({ type: 'TXT', name: '_dmarc.loja-exemplo.com.br', content: '"v=DMARC1; p=reject"' });

    const bad = await owner.request({
      method: 'POST',
      url: `/v1/sending-domains/${domain.id}/cloudflare-setups`,
      payload: { api_token: 'token-errado-com-tamanho-ok' },
    });
    expect(bad.statusCode).toBe(422);

    cfCalls.length = 0;
    const setup = await owner.request({
      method: 'POST',
      url: `/v1/sending-domains/${domain.id}/cloudflare-setups`,
      payload: { api_token: 'token-cloudflare-valido-123456' },
    });
    expect(setup.statusCode, setup.body).toBe(200);
    const outcomes = setup
      .json<{ results: { purpose: string; outcome: string }[] }>()
      .results.map((r) => `${r.purpose}:${r.outcome}`);
    expect(outcomes).toEqual([
      'dkim:exists',
      'dkim:created',
      'dkim:created',
      'mail_from_mx:conflict',
      'mail_from_spf:created',
      'dmarc:skipped',
    ]);
    const posts = cfCalls.filter((c) => c.method === 'POST').map((c) => c.body);
    expect(posts).toHaveLength(3);
    expect(posts[0]).toMatchObject({ type: 'CNAME', ttl: 1, proxied: false });
    expect(posts[2]).toMatchObject({ type: 'TXT', content: '"v=spf1 include:amazonses.com ~all"', ttl: 1 });
    expect(cfCalls.every((c) => c.auth === 'Bearer token-cloudflare-valido-123456')).toBe(true);

    const audit = await h.db.select().from(auditLog);
    expect(JSON.stringify(audit)).not.toContain('token-cloudflare-valido');
    expect(JSON.stringify(audit)).not.toContain('token-errado');
  });
});
