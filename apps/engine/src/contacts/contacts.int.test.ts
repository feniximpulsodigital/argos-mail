import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { systemActor } from '../access/permissions.ts';
import { bootstrapBody, startEngineHarness, type ConsoleClient, type EngineHarness } from '../testing/harness.ts';

let h: EngineHarness;
let owner: ConsoleClient;
let ws = '';

beforeAll(async () => {
  h = await startEngineHarness();
  owner = await h.setupOwner();
  ws = owner.workspaceId;
}, 120_000);

afterAll(async () => {
  await h.close();
});

const confirmPath = (text: string) => /https:\/\/cliente\.argos\.test(\/p\/confirmar\/\S+)/.exec(text)?.[1] ?? '';

async function createContact(email: string, extra: Record<string, unknown> = {}) {
  const response = await owner.request({ method: 'POST', url: '/v1/contacts', payload: { email, ...extra } });
  if (response.statusCode !== 201) throw new Error(response.body);
  return response.json<{ id: string; email: string }>();
}

async function createList(payload: Record<string, unknown>) {
  const response = await owner.request({ method: 'POST', url: '/v1/lists', payload });
  if (response.statusCode !== 201) throw new Error(response.body);
  return response.json<{ id: string }>().id;
}

async function statusOf(listId: string, contactId: string) {
  const row = await h.pool.query('SELECT status FROM subscriptions WHERE list_id = $1 AND contact_id = $2', [
    listId,
    contactId,
  ]);
  return (row.rows[0] as { status: string } | undefined)?.status ?? null;
}

const link = (contactId: string, listId: string | null = null) =>
  h.services.publicLists.linkToken({ workspaceId: ws, contactId, listId });

const form = (url: string, body: string) =>
  h.publicApp.inject({
    method: 'POST',
    url,
    payload: body,
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
  });

describe('contatos e campos personalizados', () => {
  it('cria com email normalizado, recusa duplicado e campo personalizado desconhecido ou do tipo errado', async () => {
    const field = await owner.request({
      method: 'POST',
      url: '/v1/custom-fields',
      payload: { key: 'plano', label: 'Plano', type: 'text' },
    });
    expect(field.statusCode).toBe(201);
    await owner.request({
      method: 'POST',
      url: '/v1/custom-fields',
      payload: { key: 'pontos', label: 'Pontos', type: 'number' },
    });
    const contact = await createContact('  Ana@Exemplo.TEST ', {
      first_name: 'Ana',
      custom: { plano: 'ouro', pontos: '12,5' },
    });
    expect(contact.email).toBe('ana@exemplo.test');
    const got = await owner.request({ method: 'GET', url: `/v1/contacts/${contact.id}` });
    expect(got.json()).toMatchObject({ custom: { plano: 'ouro', pontos: 12.5 }, subscriptions: [] });
    expect(
      (await owner.request({ method: 'POST', url: '/v1/contacts', payload: { email: 'ana@exemplo.test' } })).statusCode,
    ).toBe(409);
    const unknown = await owner.request({
      method: 'POST',
      url: '/v1/contacts',
      payload: { email: 'b@x.test', custom: { cor: 'azul' } },
    });
    expect(unknown.statusCode).toBe(422);
    const wrongType = await owner.request({
      method: 'PATCH',
      url: `/v1/contacts/${contact.id}`,
      payload: { custom: { pontos: 'muitos' } },
    });
    expect(wrongType.statusCode).toBe(422);
  });

  it('consentimento de rastreamento fica registrado com data e origem; a linha do tempo mostra tudo', async () => {
    const contact = await createContact('consent@x.test', { track_opens: true, track_clicks: false });
    await owner.request({ method: 'PATCH', url: `/v1/contacts/${contact.id}`, payload: { track_clicks: true } });
    const records = await h.pool.query(
      'SELECT kind, granted, source FROM consent_records WHERE contact_id = $1 ORDER BY id',
      [contact.id],
    );
    expect(records.rows).toEqual([
      { kind: 'tracking_opens', granted: true, source: 'api' },
      { kind: 'tracking_clicks', granted: false, source: 'api' },
      { kind: 'tracking_clicks', granted: true, source: 'api' },
    ]);
    const timeline = await owner.request({ method: 'GET', url: `/v1/contacts/${contact.id}/timeline` });
    expect(timeline.json<{ data: { kind: string }[] }>().data.map((e) => e.kind)).toEqual(
      expect.arrayContaining(['contact.created', 'consent.tracking', 'contact.updated']),
    );
  });

  it('busca e paginação por cursor', async () => {
    for (let i = 0; i < 5; i++) await createContact(`pagina${String(i)}@x.test`);
    const first = await owner.request({ method: 'GET', url: '/v1/contacts?limit=2&q=pagina' });
    const page = first.json<{ data: { email: string }[]; next_cursor: string }>();
    expect(page.data).toHaveLength(2);
    const second = await owner.request({
      method: 'GET',
      url: `/v1/contacts?limit=10&q=pagina&cursor=${page.next_cursor}`,
    });
    expect(second.json<{ data: unknown[]; next_cursor: null }>()).toMatchObject({ next_cursor: null });
    expect(second.json<{ data: unknown[] }>().data).toHaveLength(3);
  });
});

describe('listas, double opt-in e descadastro', () => {
  let newsletter = '';
  let contactId = '';

  it('inscrição pela equipe numa lista com double opt-in fica pendente até o contato confirmar', async () => {
    newsletter = await createList({ name: 'Novidades', visibility: 'public', double_opt_in: true });
    contactId = (await createContact('duplo@x.test')).id;
    const sub = await owner.request({
      method: 'POST',
      url: `/v1/lists/${newsletter}/subscriptions`,
      payload: { contact_id: contactId },
    });
    expect(sub.json()).toMatchObject({ status: 'pending' });
    const mail = h.mailer.sent.find((m) => m.to === 'duplo@x.test');
    expect(mail?.subject).toContain('Novidades');
    const path = confirmPath(mail?.text ?? '');

    const page = await h.publicApp.inject({ method: 'GET', url: path });
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain('<form method="post">');
    expect(await statusOf(newsletter, contactId)).toBe('pending'); // abrir o link não confirma
    const confirmed = await h.publicApp.inject({ method: 'POST', url: path });
    expect(confirmed.body).toContain('Inscrição confirmada');
    expect(await statusOf(newsletter, contactId)).toBe('active');
    expect((await h.publicApp.inject({ method: 'POST', url: path })).statusCode).toBe(404);
  });

  it('descadastro pelo link pede o clique, pode ser desfeito, e o POST de um clique (RFC 8058) funciona', async () => {
    const token = link(contactId, newsletter);
    const page = await h.publicApp.inject({ method: 'GET', url: `/p/descadastro/${token}` });
    expect(page.body).toContain('Novidades');
    expect(await statusOf(newsletter, contactId)).toBe('active');

    const done = await form(`/p/descadastro/${token}`, 'confirm=1');
    expect(done.body).toContain('Desfazer');
    expect(await statusOf(newsletter, contactId)).toBe('unsubscribed');
    const undo = await h.publicApp.inject({ method: 'POST', url: `/p/descadastro/${token}/desfazer` });
    expect(undo.body).toContain('Novidades');
    expect(await statusOf(newsletter, contactId)).toBe('active');

    const oneClick = await form(`/p/descadastro/${token}`, 'List-Unsubscribe=One-Click');
    expect(oneClick.statusCode).toBe(200);
    expect(await statusOf(newsletter, contactId)).toBe('unsubscribed');
    expect((await h.publicApp.inject({ method: 'GET', url: '/p/descadastro/token-adulterado.xyz' })).statusCode).toBe(
      404,
    );
  });

  it('nada reinscreve sozinho: a equipe só reinscreve com resubscribe=true, e fica no audit log', async () => {
    const plain = await owner.request({
      method: 'POST',
      url: `/v1/lists/${newsletter}/subscriptions`,
      payload: { contact_id: contactId },
    });
    expect(plain.statusCode).toBe(409);
    const explicit = await owner.request({
      method: 'POST',
      url: `/v1/lists/${newsletter}/subscriptions`,
      payload: { contact_id: contactId, resubscribe: true, require_confirmation: false },
    });
    expect(explicit.json()).toMatchObject({ status: 'active' });
    const audit = await owner.request({ method: 'GET', url: '/v1/audit-log' });
    expect(audit.json<{ data: { action: string }[] }>().data.map((e) => e.action)).toContain(
      'subscriptions.resubscribe',
    );
  });

  it('quem reclamou de spam não volta pela equipe, nem com resubscribe', async () => {
    const angry = await createContact('spam@x.test');
    const list = await h.services.lists.find(ws, newsletter);
    const row = await h.services.contacts.findByEmail(ws, 'spam@x.test');
    if (!row) throw new Error('contato sumiu');
    await h.db.transaction((tx) =>
      h.services.lists.applyStatus(tx, {
        list,
        contact: row,
        status: 'complained',
        source: 'feedback_loop',
        actor: systemActor('teste', ws),
      }),
    );
    const attempt = await owner.request({
      method: 'POST',
      url: `/v1/lists/${newsletter}/subscriptions`,
      payload: { contact_id: angry.id, resubscribe: true },
    });
    expect(attempt.statusCode).toBe(409);
  });
});

describe('formulário público e central de preferências', () => {
  let openList = '';

  it('lista privada não aceita formulário; pública inscreve na hora (sem double opt-in), com CORS', async () => {
    const secret = await createList({ name: 'Interna', visibility: 'private' });
    const hidden = await h.publicApp.inject({
      method: 'POST',
      url: `/public/lists/${secret}/subscriptions`,
      payload: { email: 'x@x.test' },
    });
    expect(hidden.statusCode).toBe(404);

    openList = await createList({ name: 'Ofertas', visibility: 'public' });
    const response = await h.publicApp.inject({
      method: 'POST',
      url: `/public/lists/${openList}/subscriptions`,
      payload: { email: 'Visitante@X.test', first_name: 'Vi' },
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({ status: 'active' });
    expect(response.headers['access-control-allow-origin']).toBe('*');
    const created = await h.services.contacts.findByEmail(ws, 'visitante@x.test');
    expect(created?.firstName).toBe('Vi');
  });

  it('formulário HTML responde página (ou redireciona); visitante não sobrescreve dados do contato', async () => {
    const page = await form(`/public/lists/${openList}/subscriptions`, 'email=visitante%40x.test&first_name=Outro');
    expect(page.headers['content-type']).toContain('text/html');
    expect((await h.services.contacts.findByEmail(ws, 'visitante@x.test'))?.firstName).toBe('Vi');
    const redirect = await form(
      `/public/lists/${openList}/subscriptions`,
      `email=novo-form%40x.test&redirect_to=${encodeURIComponent('https://loja.test/obrigado')}`,
    );
    expect(redirect.statusCode).toBe(303);
    expect(redirect.headers.location).toBe('https://loja.test/obrigado');
  });

  it('quem saiu e volta pelo formulário precisa confirmar por email', async () => {
    const contact = await h.services.contacts.findByEmail(ws, 'visitante@x.test');
    if (!contact) throw new Error('sem contato');
    await form(`/p/descadastro/${link(contact.id, openList)}`, 'confirm=1');
    expect(await statusOf(openList, contact.id)).toBe('unsubscribed');
    const again = await h.publicApp.inject({
      method: 'POST',
      url: `/public/lists/${openList}/subscriptions`,
      payload: { email: 'visitante@x.test' },
    });
    expect(again.json()).toEqual({ status: 'pending' });
    const mail = h.mailer.sent.filter((m) => m.to === 'visitante@x.test').at(-1);
    await h.publicApp.inject({ method: 'POST', url: confirmPath(mail?.text ?? '') });
    expect(await statusOf(openList, contact.id)).toBe('active');
  });

  it('com Turnstile configurado no workspace, o formulário exige o captcha', async () => {
    const update = await owner.request({
      method: 'PATCH',
      url: `/console-api/workspaces/${ws}`,
      payload: { turnstile_site_key: '0x4AAAA-site', turnstile_secret: '0x4AAAA-segredo' },
    });
    expect(update.json()).toMatchObject({ turnstile_configured: true });
    const enc = await h.pool.query('SELECT turnstile_secret_enc FROM workspaces WHERE id = $1', [ws]);
    expect(JSON.stringify(enc.rows)).not.toContain('0x4AAAA-segredo');
    const without = await h.publicApp.inject({
      method: 'POST',
      url: `/public/lists/${openList}/subscriptions`,
      payload: { email: 'robo@x.test' },
    });
    expect(without.statusCode).toBe(422);
    const withCaptcha = await h.publicApp.inject({
      method: 'POST',
      url: `/public/lists/${openList}/subscriptions`,
      payload: { email: 'humano@x.test', captcha_token: 'captcha-ok' },
    });
    expect(withCaptcha.statusCode).toBe(200);
    const pageHtml = await h.publicApp.inject({ method: 'GET', url: `/public/lists/${openList}/form` });
    expect(pageHtml.body).toContain('data-sitekey="0x4AAAA-site"');
    await owner.request({
      method: 'PATCH',
      url: `/console-api/workspaces/${ws}`,
      payload: { turnstile_site_key: null, turnstile_secret: null },
    });
  });

  it('central de preferências: sai de lista e recusa rastreamento, com registro de consentimento', async () => {
    const contact = await h.services.contacts.findByEmail(ws, 'humano@x.test');
    if (!contact) throw new Error('sem contato');
    const token = link(contact.id);
    const page = await h.publicApp.inject({ method: 'GET', url: `/p/preferencias/${token}` });
    expect(page.body).toContain('Ofertas');
    expect(page.body).not.toContain('Interna');
    const saved = await form(`/p/preferencias/${token}`, 'track_opens=1');
    expect(saved.body).toContain('Preferências salvas');
    expect(await statusOf(openList, contact.id)).toBe('unsubscribed');
    const after = await h.services.contacts.findByEmail(ws, 'humano@x.test');
    expect(after).toMatchObject({ trackOpens: true, trackClicks: false, trackingConsentSource: 'preference_center' });
  });
});

describe('importação CSV e memória de supressão', () => {
  let listId = '';

  async function importCsv(csv: string, mapping: Record<string, unknown>) {
    const upload = await owner.request({
      method: 'POST',
      url: '/v1/contact-imports?filename=base.csv',
      payload: csv,
      headers: { 'content-type': 'text/csv' },
    });
    if (upload.statusCode !== 201) throw new Error(upload.body);
    const info = upload.json<{ id: string; suggested_mapping: Record<string, string> }>();
    const started = await owner.request({
      method: 'PUT',
      url: `/v1/contact-imports/${info.id}/mapping`,
      payload: { columns: info.suggested_mapping, ...mapping },
    });
    if (started.statusCode !== 202) throw new Error(started.body);
    const report = await owner.request({ method: 'GET', url: `/v1/contact-imports/${info.id}` });
    return { info, report: report.json<Record<string, unknown> & { errors: { row: number; message: string }[] }>() };
  }

  it('importa com mapeamento sugerido, atualiza existentes sem apagar dados e relata erros por linha', async () => {
    listId = await createList({ name: 'Clientes' });
    await createContact('ja-existe@x.test', { first_name: 'Antigo', last_name: 'Sobrenome' });
    const csv =
      'E-mail;Nome;Plano\nnovo1@x.test;Um;ouro\nJA-EXISTE@x.test;Novo nome;\nnão-é-email;X;\nnovo1@x.test;Repetido;\n';
    const { info, report } = await importCsv(csv, { list_ids: [listId], update_existing: true });
    expect(info.suggested_mapping).toEqual({ 'E-mail': 'email', Nome: 'first_name', Plano: 'custom.plano' });
    expect(report).toMatchObject({ status: 'completed', total_rows: 4, created: 1, updated: 1, errors_count: 2 });
    expect(report.errors.map((e) => e.row)).toEqual([4, 5]);
    const existing = await h.services.contacts.findByEmail(ws, 'ja-existe@x.test');
    expect(existing).toMatchObject({ firstName: 'Novo nome', lastName: 'Sobrenome' });
    expect((await h.services.contacts.findByEmail(ws, 'novo1@x.test'))?.custom).toEqual({ plano: 'ouro' });
    expect(await statusOf(listId, existing?.id ?? '')).toBe('active');
    const content = await h.pool.query('SELECT content FROM contact_imports WHERE id = $1', [info.id]);
    expect(content.rows[0]).toEqual({ content: null }); // o arquivo não fica guardado
  });

  it('contato apagado (LGPD) e reimportado continua descadastrado; quem reclamou volta bloqueado', async () => {
    const leaver = await createContact('saiu@x.test');
    await owner.request({
      method: 'POST',
      url: `/v1/lists/${listId}/subscriptions`,
      payload: { contact_id: leaver.id },
    });
    await form(`/p/descadastro/${link(leaver.id, listId)}`, 'confirm=1');
    const complainer = await h.services.contacts.findByEmail(ws, 'spam@x.test');
    expect((await owner.request({ method: 'DELETE', url: `/v1/contacts/${leaver.id}` })).statusCode).toBe(204);
    expect((await owner.request({ method: 'DELETE', url: `/v1/contacts/${complainer?.id ?? ''}` })).statusCode).toBe(
      204,
    );
    const gone = await h.pool.query(
      "SELECT count(*)::int AS n FROM contacts WHERE email IN ('saiu@x.test','spam@x.test')",
    );
    expect(gone.rows[0]).toEqual({ n: 0 });
    const hashes = await h.pool.query('SELECT email_hash FROM suppressions');
    expect(JSON.stringify(hashes.rows)).not.toContain('saiu@x.test');

    await importCsv('email\nsaiu@x.test\nspam@x.test\nlimpo@x.test\n', { list_ids: [listId] });
    const back = await h.services.contacts.findByEmail(ws, 'saiu@x.test');
    const angry = await h.services.contacts.findByEmail(ws, 'spam@x.test');
    const clean = await h.services.contacts.findByEmail(ws, 'limpo@x.test');
    expect(await statusOf(listId, back?.id ?? '')).toBe('unsubscribed');
    expect(await statusOf(listId, angry?.id ?? '')).toBe('complained');
    expect(await statusOf(listId, clean?.id ?? '')).toBe('active');
  });

  it('sem excedente, o limite de contatos é rígido na API e na importação', async () => {
    const [{ n } = { n: 0 }] = (await h.pool.query('SELECT count(*)::int AS n FROM contacts')).rows as { n: number }[];
    const limits = bootstrapBody({ contacts: n + 1, overage: false }).settings;
    expect((await h.signed('PUT', '/internal/limits', limits)).statusCode).toBe(200);
    await createContact('ultimo@x.test');
    const over = await owner.request({ method: 'POST', url: '/v1/contacts', payload: { email: 'passou@x.test' } });
    expect(over.statusCode).toBe(422);
    expect(over.json()).toMatchObject({ resource: 'contacts', limit: n + 1 });
    const { report } = await importCsv('email\nultimo@x.test\npassou2@x.test\n', {});
    expect(report).toMatchObject({ updated: 1, created: 0, errors_count: 1 });
    expect(report.errors[0]?.message).toContain('limite');
    await h.signed('PUT', '/internal/limits', bootstrapBody().settings);
  });
});

describe('lote de contatos pela API', () => {
  it('cria, atualiza ou ignora item a item, sem parar no item com erro', async () => {
    await createContact('lote-existente@exemplo.test', { first_name: 'Antigo' });
    const batch = (payload: Record<string, unknown>) =>
      owner.request({ method: 'POST', url: '/v1/contact-batches', payload });

    const response = await batch({
      contacts: [
        { email: 'Lote-Novo@Exemplo.test', first_name: 'Novo' },
        { email: 'lote-existente@exemplo.test', first_name: 'Atualizado' },
        { email: 'lote-ruim@exemplo.test', custom: { campo_que_nao_existe: 1 } },
      ],
    });
    expect(response.statusCode).toBe(200);
    const body = response.json<{
      created: number;
      updated: number;
      errors: number;
      results: { index: number; email: string; status: string; error?: string }[];
    }>();
    expect(body).toMatchObject({ created: 1, updated: 1, skipped: 0, errors: 1 });
    expect(body.results.map((r) => [r.index, r.email, r.status])).toEqual([
      [0, 'lote-novo@exemplo.test', 'created'],
      [1, 'lote-existente@exemplo.test', 'updated'],
      [2, 'lote-ruim@exemplo.test', 'error'],
    ]);
    expect(body.results[2]?.error).toBeTruthy();
    const updated = await h.pool.query("SELECT first_name FROM contacts WHERE email = 'lote-existente@exemplo.test'");
    expect((updated.rows[0] as { first_name: string }).first_name).toBe('Atualizado');

    const skipped = await batch({
      contacts: [{ email: 'lote-existente@exemplo.test', first_name: 'Outra vez' }],
      update_existing: false,
    });
    expect(skipped.json()).toMatchObject({ skipped: 1, updated: 0 });

    // Email inválido é erro de validação do corpo inteiro (422), como em qualquer rota.
    expect((await batch({ contacts: [{ email: 'nao-e-email' }] })).statusCode).toBe(422);
    expect((await batch({ contacts: [] })).statusCode).toBe(422);
  });

  it('chave sem contacts.write recebe 403 nomeando a permissão', async () => {
    const key = await owner.request({
      method: 'POST',
      url: '/v1/api-keys',
      payload: { name: 'só leitura', permissions: ['contacts.read'] },
    });
    const secret = key.json<{ secret: string }>().secret;
    const denied = await h.publicApp.inject({
      method: 'POST',
      url: '/v1/contact-batches',
      headers: { authorization: `Bearer ${secret}` },
      payload: { contacts: [{ email: 'x@exemplo.test' }] },
    });
    expect(denied.statusCode).toBe(403);
    expect(denied.json()).toMatchObject({ required_permission: 'contacts.write' });
  });
});
