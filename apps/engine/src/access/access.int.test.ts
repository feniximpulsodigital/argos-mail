import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  cookieFrom,
  startEngineHarness,
  tokenFromUrl,
  type ConsoleClient,
  type EngineHarness,
} from '../testing/harness.ts';

let h: EngineHarness;
let owner: ConsoleClient;
let mainWs = '';
let otherWs = '';

beforeAll(async () => {
  h = await startEngineHarness();
  owner = await h.setupOwner();
  mainWs = owner.workspaceId;
  const created = await owner.request({ method: 'POST', url: '/console-api/workspaces', payload: { name: 'Loja 2' } });
  otherWs = created.json<{ id: string }>().id;
}, 120_000);

afterAll(async () => {
  await h.close();
});

async function invite(
  email: string,
  workspaces: { workspace_id: string; permissions: string[] }[],
): Promise<ConsoleClient> {
  const response = await owner.request({
    method: 'POST',
    url: '/console-api/members',
    payload: { email, name: email.split('@')[0], workspaces },
  });
  if (response.statusCode !== 201) throw new Error(response.body);
  const mail = h.mailer.sent.find((m) => m.to === email);
  const url = /(https:\/\/\S+activate#token=\S+)/.exec(mail?.text ?? '')?.[1] ?? '';
  const activation = await h.publicApp.inject({
    method: 'POST',
    url: '/console-api/activation',
    payload: { token: tokenFromUrl(url), password: 'senha-do-membro-forte' },
  });
  if (activation.statusCode !== 200) throw new Error(activation.body);
  return h.client(cookieFrom(activation), workspaces[0]?.workspace_id);
}

describe('workspaces', () => {
  it('o owner cria até o limite do plano (2 no teste) e o 3º recebe 422 de limite', async () => {
    const third = await owner.request({ method: 'POST', url: '/console-api/workspaces', payload: { name: 'Demais' } });
    expect(third.statusCode).toBe(422);
    expect(third.json()).toMatchObject({
      type: 'https://argosmail.com.br/problemas/limite-do-plano',
      resource: 'workspaces',
      limit: 2,
    });
  });

  it('cada workspace tem os próprios contatos', async () => {
    await owner.request({ method: 'POST', url: '/v1/contacts', payload: { email: 'so-no-principal@x.test' } });
    const inOther = await owner.request({
      method: 'GET',
      url: '/v1/contacts',
      headers: { 'x-argos-workspace': otherWs },
    });
    expect(inOther.json<{ data: unknown[] }>().data).toEqual([]);
  });
});

describe('permissões de membros (tabela de leitura/escrita)', () => {
  let reader: ConsoleClient;

  it('membro com contacts.read lê, mas não cria (403 nomeando a permissão, tentativa no audit log)', async () => {
    reader = await invite('leitor@cliente.test', [{ workspace_id: mainWs, permissions: ['contacts.read'] }]);
    expect((await reader.request({ method: 'GET', url: '/v1/contacts' })).statusCode).toBe(200);
    const denied = await reader.request({ method: 'POST', url: '/v1/contacts', payload: { email: 'novo@x.test' } });
    expect(denied.statusCode).toBe(403);
    expect(denied.json()).toMatchObject({ required_permission: 'contacts.write' });
    expect((await reader.request({ method: 'GET', url: '/v1/lists' })).json()).toMatchObject({
      required_permission: 'lists.read',
    });

    const audit = await owner.request({ method: 'GET', url: '/v1/audit-log' });
    const attempt = audit
      .json<{ data: { action: string; allowed: boolean; actor: string }[] }>()
      .data.find((e) => e.action === 'contacts.create' && !e.allowed);
    expect(attempt).toMatchObject({ actor: 'leitor@cliente.test', allowed: false });
  });

  it('membro não entra em workspace que não é dele nem nas rotas do owner', async () => {
    const other = await reader.request({
      method: 'GET',
      url: '/v1/contacts',
      headers: { 'x-argos-workspace': otherWs },
    });
    expect(other.statusCode).toBe(403);
    expect((await reader.request({ method: 'GET', url: '/console-api/members' })).statusCode).toBe(403);
    expect(
      (await reader.request({ method: 'POST', url: '/console-api/workspaces', payload: { name: 'x' } })).statusCode,
    ).toBe(403);
    const session = await reader.request({ method: 'GET', url: '/console-api/session' });
    expect(session.json<{ workspaces: { id: string; permissions: string[] }[] }>().workspaces).toEqual([
      expect.objectContaining({ id: mainWs, permissions: ['contacts.read'] }),
    ]);
  });

  it('escrita inclui leitura; permissão nova vale na próxima requisição', async () => {
    const members = await owner.request({ method: 'GET', url: '/console-api/members' });
    const id =
      members.json<{ data: { id: string; email: string }[] }>().data.find((m) => m.email === 'leitor@cliente.test')
        ?.id ?? '';
    const update = await owner.request({
      method: 'PATCH',
      url: `/console-api/members/${id}`,
      payload: { workspaces: [{ workspace_id: mainWs, permissions: ['contacts.write', 'lists.write'] }] },
    });
    expect(update.statusCode).toBe(204);
    expect((await reader.request({ method: 'GET', url: '/v1/lists' })).statusCode).toBe(200);
    expect(
      (await reader.request({ method: 'POST', url: '/v1/contacts', payload: { email: 'agora@x.test' } })).statusCode,
    ).toBe(201);
  });

  it('desativar o membro derruba as sessões dele na hora', async () => {
    const members = await owner.request({ method: 'GET', url: '/console-api/members' });
    const id =
      members.json<{ data: { id: string; email: string }[] }>().data.find((m) => m.email === 'leitor@cliente.test')
        ?.id ?? '';
    expect((await owner.request({ method: 'DELETE', url: `/console-api/members/${id}` })).statusCode).toBe(204);
    expect((await reader.request({ method: 'GET', url: '/v1/contacts' })).statusCode).toBe(401);
  });

  it('com 2FA obrigatório, o membro só entra depois de configurar', async () => {
    expect(
      (await owner.request({ method: 'PUT', url: '/console-api/security', payload: { require_totp: true } }))
        .statusCode,
    ).toBe(200);
    await invite('seguro@cliente.test', [{ workspace_id: mainWs, permissions: ['contacts.read'] }]).catch(
      () => undefined,
    );
    const login = await h.publicApp.inject({
      method: 'POST',
      url: '/console-api/session',
      payload: { email: 'seguro@cliente.test', password: 'senha-do-membro-forte' },
    });
    expect(login.json()).toMatchObject({ stage: 'pending_2fa', next: 'totp_setup' });
    expect(
      (await owner.request({ method: 'PUT', url: '/console-api/security', payload: { require_totp: false } }))
        .statusCode,
    ).toBe(200);
  });
});

describe('chaves de API', () => {
  it('escopo por permissão, último uso e revogação', async () => {
    const created = await owner.request({
      method: 'POST',
      url: '/v1/api-keys',
      payload: { name: 'Integração loja', permissions: ['contacts.read'] },
    });
    expect(created.statusCode).toBe(201);
    const key = created.json<{ id: string; secret: string; prefix: string }>();
    expect(key.secret).toMatch(new RegExp(`^am_${key.prefix}_`));

    expect((await h.withKey(key.secret, { method: 'GET', url: '/v1/contacts' })).statusCode).toBe(200);
    const denied = await h.withKey(key.secret, { method: 'POST', url: '/v1/contacts', payload: { email: 'k@x.test' } });
    expect(denied.statusCode).toBe(403);
    expect(denied.json()).toMatchObject({ required_permission: 'contacts.write' });
    const list = await owner.request({ method: 'GET', url: '/v1/api-keys' });
    const listed = list.json<{ data: { id: string; last_used_at: string | null; secret?: string }[] }>().data[0];
    expect(listed?.last_used_at).not.toBeNull();
    expect(listed).not.toHaveProperty('secret');

    // A chave pertence ao workspace dela: o cabeçalho não muda isso.
    const other = await h.withKey(key.secret, {
      method: 'GET',
      url: '/v1/contacts',
      headers: { 'x-argos-workspace': otherWs },
    });
    expect(other.json<{ data: { email: string }[] }>().data.map((c) => c.email)).toContain('so-no-principal@x.test');

    expect((await owner.request({ method: 'DELETE', url: `/v1/api-keys/${key.id}` })).statusCode).toBe(204);
    expect((await h.withKey(key.secret, { method: 'GET', url: '/v1/contacts' })).statusCode).toBe(401);
    expect((await h.withKey('am_inventada_xyz', { method: 'GET', url: '/v1/contacts' })).statusCode).toBe(401);
  });

  it('ninguém cria chave com permissão que não tem; sem workspace, 422', async () => {
    const admin = await invite('admin@cliente.test', [
      { workspace_id: mainWs, permissions: ['settings.write', 'contacts.read'] },
    ]);
    const tooMuch = await admin.request({
      method: 'POST',
      url: '/v1/api-keys',
      payload: { name: 'x', permissions: ['contacts.write'] },
    });
    expect(tooMuch.statusCode).toBe(403);
    const noWs = await h.publicApp.inject({ method: 'GET', url: '/v1/contacts', headers: { cookie: owner.cookie } });
    expect(noWs.statusCode).toBe(422);
    expect((await h.publicApp.inject({ method: 'GET', url: '/v1/contacts' })).statusCode).toBe(401);
  });
});
