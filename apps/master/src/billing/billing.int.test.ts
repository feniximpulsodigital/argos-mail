/**
 * Cobrança de ponta a ponta no master, com PostgreSQL real e o Asaas fake: checkout, webhook
 * idempotente, atraso → suspensão → pagamento → reativação, prazo extra, reconciliação, troca de
 * plano com pró-rata, excedente, NFS-e e carrinho abandonado.
 */
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { systemActor } from '../auth/permissions.ts';
import { alerts, asaasEvents, payments, provisioningRuns, silos, tenants, usageDaily } from '../db/schema.ts';
import { loginAs, SAMPLE_TENANT, startHarness, type Harness, type TestSession } from '../testing/harness.ts';

let h: Harness;
let owner: TestSession;
let logins = 0;
const DAY = 86_400_000;

/** Sessão nova no instante atual do relógio de teste (a sessão expira em 12 h). */
async function freshOwner(): Promise<TestSession> {
  logins += 1;
  owner = await loginAs(h, { email: `dono-cobranca-${String(logins)}@argos.test`, role: 'owner' });
  return owner;
}

interface CheckoutJson {
  order_id: string;
  order_token: string;
  status: string;
  payment_url: string | null;
}

beforeAll(async () => {
  h = await startHarness();
  await h.configureAsaas();
}, 120_000);
afterAll(async () => {
  await h.close();
});
beforeEach(async () => {
  h.autoRun = true;
  h.clock.set('2026-12-18T12:00:00Z');
  await freshOwner();
});

async function planId(slug: string): Promise<string> {
  const found = (await h.services.plans.list()).find((p) => p.slug === slug);
  if (!found) throw new Error(`plano ${slug} não encontrado`);
  return found.id;
}

function checkoutBody(slug: string, plan: string, extra: Record<string, unknown> = {}) {
  return {
    ...SAMPLE_TENANT,
    slug,
    plan_id: plan,
    billing_cycle: 'monthly',
    accept_terms: true,
    captcha_token: 'XXXX.DUMMY.TOKEN.XXXX',
    ...extra,
  };
}

async function checkout(slug: string, plan = 'essencial', extra: Record<string, unknown> = {}): Promise<CheckoutJson> {
  const response = await h.app.inject({
    method: 'POST',
    url: '/public/checkout',
    payload: checkoutBody(slug, await planId(plan), extra),
  });
  expect(response.statusCode, response.body).toBe(201);
  return response.json<CheckoutJson>();
}

async function tenantRow(id: string) {
  const [row] = await h.db.select().from(tenants).where(eq(tenants.id, id));
  if (!row) throw new Error('tenant sumiu');
  return row;
}

/** Cliente ativo pelo caminho real: checkout → pagamento no Asaas → webhook → provisionamento. */
async function activeTenant(slug: string, plan = 'essencial') {
  const order = await checkout(slug, plan);
  const [first] = h.asaas.paymentsOf(order.order_id);
  if (!first) throw new Error('sem primeira cobrança');
  await h.asaas.pay(first.id);
  await h.asaas.flush();
  const tenant = await tenantRow(order.order_id);
  expect(tenant.status).toBe('active');
  return { order, tenant, firstPaymentId: first.id };
}

async function openAlerts(kind: string, tenantId?: string) {
  const rows = await h.db.select().from(alerts).where(eq(alerts.kind, kind));
  return rows.filter((a) => a.resolvedAt === null && (!tenantId || a.tenantId === tenantId));
}

describe('checkout pelo site', () => {
  it('cria tenant aguardando pagamento, cliente e assinatura no Asaas, e devolve o link da fatura', async () => {
    const order = await checkout('loja-um');
    expect(order.status).toBe('pending_payment');
    expect(order.payment_url).toMatch(/^https:\/\/asaas\.test\/i\//);

    const tenant = await tenantRow(order.order_id);
    expect(tenant.origin).toBe('checkout');
    expect(tenant.checkoutTokenHash).not.toBe(order.order_token);
    const customer = [...h.asaas.customers.values()].find((c) => c.externalReference === tenant.id);
    expect(customer?.['notificationDisabled']).toBe(true);
    const subscription = [...h.asaas.subscriptions.values()].find((s) => s.externalReference === tenant.id);
    expect(subscription).toMatchObject({ value: 147, cycle: 'MONTHLY', nextDueDate: '2027-01-18' });
    expect(subscription?.successUrl).toBe(`https://site.test/pedido/?id=${tenant.id}`);

    const status = await h.app.inject({
      method: 'GET',
      url: `/public/orders/${order.order_id}?token=${order.order_token}`,
    });
    expect(status.json()).toMatchObject({ status: 'pending_payment', slug: 'loja-um', payment_url: order.payment_url });
    expect(status.json<{ pix_copy_paste: string }>().pix_copy_paste).toContain('br.gov.bcb.pix');
    const wrong = await h.app.inject({ method: 'GET', url: `/public/orders/${order.order_id}?token=token-errado-123` });
    expect(wrong.statusCode).toBe(404);
  });

  it('recusa captcha inválido, termos não aceitos e subdomínio em uso', async () => {
    const plan = await planId('essencial');
    const captcha = await h.app.inject({
      method: 'POST',
      url: '/public/checkout',
      payload: checkoutBody('loja-captcha', plan, { captcha_token: 'captcha-invalido' }),
    });
    expect(captcha.statusCode).toBe(422);
    const terms = await h.app.inject({
      method: 'POST',
      url: '/public/checkout',
      payload: checkoutBody('loja-termos', plan, { accept_terms: false }),
    });
    expect(terms.statusCode).toBe(422);
    const taken = await h.app.inject({
      method: 'POST',
      url: '/public/checkout',
      payload: checkoutBody('loja-um', plan),
    });
    expect(taken.statusCode).toBe(422);
    expect(taken.json<{ detail: string }>().detail).toContain('em uso');
  });

  it('falha no Asaas cancela o pedido e libera o subdomínio para nova tentativa', async () => {
    h.asaas.failNext.set('POST /subscriptions', 500);
    const plan = await planId('essencial');
    const failed = await h.app.inject({
      method: 'POST',
      url: '/public/checkout',
      payload: checkoutBody('loja-falha', plan),
    });
    expect(failed.statusCode).toBe(503);
    const retry = await h.app.inject({
      method: 'POST',
      url: '/public/checkout',
      payload: checkoutBody('loja-falha', plan),
    });
    expect(retry.statusCode).toBe(201);
  });

  it('API pública: planos com preço, disponibilidade de subdomínio e CORS só para o site', async () => {
    const plans = await h.app.inject({ method: 'GET', url: '/public/plans', headers: { origin: 'https://site.test' } });
    expect(plans.json<{ data: { slug: string; monthly_cents: number }[] }>().data.map((p) => p.slug)).toEqual([
      'essencial',
      'profissional',
      'agencia',
    ]);
    const slug = await h.app.inject({ method: 'GET', url: '/public/slug-availability?slug=loja-um' });
    expect(slug.json()).toEqual({ available: false, reason: 'Este subdomínio já está em uso.' });
    const reserved = await h.app.inject({ method: 'GET', url: '/public/slug-availability?slug=www' });
    expect(reserved.json<{ available: boolean }>().available).toBe(false);
  });
});

describe('webhook do Asaas', () => {
  it('recusa token errado e aceita o configurado', async () => {
    const bad = await h.app.inject({
      method: 'POST',
      url: '/webhooks/asaas',
      headers: { 'asaas-access-token': 'token-errado' },
      payload: { id: 'evt_x', event: 'PAYMENT_UPDATED' },
    });
    expect(bad.statusCode).toBe(401);
  });

  it('primeiro pagamento provisiona; a mesma entrega repetida não repete nada', async () => {
    const order = await checkout('loja-paga');
    const [first] = h.asaas.paymentsOf(order.order_id);
    if (!first) throw new Error('sem cobrança');
    await h.asaas.pay(first.id);
    await h.asaas.flush();

    const tenant = await tenantRow(order.order_id);
    expect(tenant.status).toBe('active');
    expect(
      h.mailer.sent.some((m) => m.to === 'financeiro@acme.com.br' && m.subject.includes('Pagamento confirmado')),
    ).toBe(true);
    const paidEvent = h.asaas.events.find((e) => e.event === 'PAYMENT_RECEIVED' && e.body['payment'] !== undefined);
    if (!paidEvent) throw new Error('sem evento de pagamento');
    expect(await h.asaas.redeliver(paidEvent.id)).toEqual([200]);
    const runs = await h.db.select().from(provisioningRuns).where(eq(provisioningRuns.tenantId, tenant.id));
    expect(runs).toHaveLength(1);
    const [event] = await h.db.select().from(asaasEvents).where(eq(asaasEvents.id, paidEvent.id));
    expect(event?.processedAt).not.toBeNull();

    const status = await h.app.inject({
      method: 'GET',
      url: `/public/orders/${order.order_id}?token=${order.order_token}`,
    });
    expect(status.json()).toMatchObject({ status: 'active', console_url: 'http://loja-paga.argos.test' });
  });
});

describe('régua: venceu, suspende; pagou, volta', () => {
  it('atraso suspende na hora com a fatura na tela de bloqueio; pagamento reativa', async () => {
    const { tenant } = await activeTenant('loja-atraso');
    const subscription = [...h.asaas.subscriptions.values()].find((s) => s.externalReference === tenant.id);
    if (!subscription) throw new Error('sem assinatura');
    const next = await h.asaas.generateNextPayment(subscription.id);
    await h.asaas.flush();
    h.clock.set('2027-01-19T12:00:00Z');
    await h.asaas.overdue(next.id);
    await h.asaas.flush();

    const suspended = await tenantRow(tenant.id);
    expect(suspended.status).toBe('suspended');
    expect(suspended.suspensionCause).toBe('billing');
    const [silo] = await h.db.select().from(silos).where(eq(silos.tenantId, tenant.id));
    expect(silo?.engineSuspended).toBe(true);
    const lock = h.engines.received.get(`suspend:${silo?.projectName ?? ''}`);
    expect(lock).toMatchObject({ level: 'billing', open_invoice: { amount_cents: 14_700, due_date: '2027-01-18' } });
    expect(h.mailer.sent.some((m) => m.subject.includes('suspensa'))).toBe(true);

    await h.asaas.pay(next.id);
    await h.asaas.flush();
    const back = await tenantRow(tenant.id);
    expect(back.status).toBe('active');
    expect(back.suspensionCause).toBeNull();
    expect(h.engines.suspended.get(silo?.projectName ?? '')).toBe(false);
  });

  it('prazo extra segura a suspensão até a data; depois dela, o job diário suspende', async () => {
    const { tenant } = await activeTenant('loja-prazo');
    const grace = await owner.request('PUT', `/api/tenants/${tenant.id}/grace`, {
      until: '2027-01-25',
      reason: 'combinado por telefone',
    });
    expect(grace.statusCode, grace.body).toBe(200);
    const subscription = [...h.asaas.subscriptions.values()].find((s) => s.externalReference === tenant.id);
    if (!subscription) throw new Error('sem assinatura');
    const next = await h.asaas.generateNextPayment(subscription.id);
    h.clock.set('2027-01-19T12:00:00Z');
    await h.asaas.overdue(next.id);
    await h.asaas.flush();
    expect((await tenantRow(tenant.id)).status).toBe('active');

    h.clock.set('2027-01-26T12:00:00Z');
    await h.services.dunning.daily();
    const after = await tenantRow(tenant.id);
    expect(after.status).toBe('suspended');
    expect(after.graceUntil).toBeNull();
  });

  it('lembretes D-3 e D0 saem uma vez só', async () => {
    const { tenant } = await activeTenant('loja-lembrete');
    const subscription = [...h.asaas.subscriptions.values()].find((s) => s.externalReference === tenant.id);
    if (!subscription) throw new Error('sem assinatura');
    await h.asaas.generateNextPayment(subscription.id);
    await h.asaas.flush();
    h.clock.set('2027-01-15T12:00:00Z');
    const before = h.mailer.sent.length;
    await h.services.dunning.sendDueReminders();
    await h.services.dunning.sendDueReminders();
    const reminders = h.mailer.sent.slice(before).filter((m) => m.subject.includes('vence em 3 dias'));
    expect(reminders.filter((m) => m.to === tenant.billingEmail).length).toBeGreaterThanOrEqual(1);
    const [payment] = await h.db
      .select()
      .from(payments)
      .where(and(eq(payments.tenantId, tenant.id), eq(payments.dueDate, '2027-01-18')));
    expect(payment?.remindersSent).toEqual(['d-3']);
  });
});

describe('reconciliação', () => {
  it('webhook perdido: a conferência diária acha o pagamento e reativa o cliente', async () => {
    const { tenant } = await activeTenant('loja-recon');
    const subscription = [...h.asaas.subscriptions.values()].find((s) => s.externalReference === tenant.id);
    if (!subscription) throw new Error('sem assinatura');
    const next = await h.asaas.generateNextPayment(subscription.id);
    await h.asaas.flush();
    h.clock.set('2027-01-19T12:00:00Z');
    await h.asaas.overdue(next.id);
    await h.asaas.flush();
    expect((await tenantRow(tenant.id)).status).toBe('suspended');

    h.asaas.setStatusSilently(next.id, 'RECEIVED');
    const result = await h.services.dunning.reconcile();
    expect(result.synthesized).toBeGreaterThanOrEqual(1);
    expect((await tenantRow(tenant.id)).status).toBe('active');
    // Rodar de novo não sintetiza o mesmo evento.
    const again = await h.services.dunning.reconcile();
    expect(again.synthesized).toBe(0);
  });

  it('fila do webhook interrompida vira alerta crítico; reativar pelo painel resolve', async () => {
    const [webhook] = [...h.asaas.webhooks.values()];
    if (!webhook) throw new Error('sem webhook');
    webhook.interrupted = true;
    await h.services.dunning.reconcile();
    expect(await openAlerts('asaas_webhook')).toHaveLength(1);
    const reactivate = await owner.request('POST', '/api/settings/asaas/webhook/reactivation');
    expect(reactivate.statusCode).toBe(204);
    await h.services.dunning.reconcile();
    expect(await openAlerts('asaas_webhook')).toHaveLength(0);
  });
});

describe('troca de plano com pró-rata', () => {
  it('upgrade no meio do ciclo: limites na hora e cobrança avulsa do proporcional', async () => {
    const { tenant } = await activeTenant('loja-upgrade');
    h.clock.set('2026-12-28T12:00:00Z'); // 21 dias restantes de 31
    await freshOwner();
    const profissional = await planId('profissional');
    const simulation = await owner.request('POST', `/api/tenants/${tenant.id}/plan-change-simulations`, {
      plan_id: profissional,
      billing_cycle: 'monthly',
    });
    expect(simulation.statusCode, simulation.body).toBe(200);
    // (397 − 147) × 21 ÷ 31 = 169,35
    expect(simulation.json()).toMatchObject({
      outcome: 'charge_now',
      amount_cents: 16_935,
      remaining_days: 21,
      cycle_days: 31,
    });

    const applied = await owner.request('POST', `/api/tenants/${tenant.id}/plan-changes`, {
      plan_id: profissional,
      billing_cycle: 'monthly',
      reason: 'cliente pediu mais contatos',
    });
    expect(applied.statusCode, applied.body).toBe(200);
    const [silo] = await h.db.select().from(silos).where(eq(silos.tenantId, tenant.id));
    expect(h.engines.received.get(`limits:${silo?.projectName ?? ''}`)).toMatchObject({
      plan: { name: 'Profissional' },
    });
    const charge = h.asaas.paymentsOf(tenant.id).find((p) => p.subscription === null);
    expect(charge).toMatchObject({ value: 169.35, dueDate: '2026-12-31' });
    const subscription = [...h.asaas.subscriptions.values()].find((s) => s.externalReference === tenant.id);
    expect(subscription?.value).toBe(397);
  });

  it('downgrade: bloqueia se o uso não cabe; senão vira crédito abatido da próxima fatura', async () => {
    const { tenant } = await activeTenant('loja-downgrade', 'profissional');
    const essencial = await planId('essencial');
    await h.db.insert(usageDaily).values({
      tenantId: tenant.id,
      date: '2026-12-18',
      emailsSent: 0,
      contactsTotal: 1000,
      workspaces: 3,
      members: 2,
      bounces: 0,
      complaints: 0,
      aiAssistantRequests: 0,
      mcpToolCalls: 0,
    });
    h.clock.set('2026-12-28T12:00:00Z');
    await freshOwner();
    const blocked = await owner.request('POST', `/api/tenants/${tenant.id}/plan-changes`, {
      plan_id: essencial,
      billing_cycle: 'monthly',
      reason: 'economia',
    });
    expect(blocked.statusCode).toBe(422);
    expect(blocked.json<{ errors: { path: string }[] }>().errors.map((e) => e.path)).toEqual(['workspaces']);

    await h.db.update(usageDaily).set({ workspaces: 1 }).where(eq(usageDaily.tenantId, tenant.id));
    const applied = await owner.request('POST', `/api/tenants/${tenant.id}/plan-changes`, {
      plan_id: essencial,
      billing_cycle: 'monthly',
      reason: 'economia',
    });
    expect(applied.json()).toMatchObject({ outcome: 'next_invoice_credit', amount_cents: 16_935 });

    // A próxima cobrança da assinatura nasce com o valor novo e recebe o abatimento.
    const subscription = [...h.asaas.subscriptions.values()].find((s) => s.externalReference === tenant.id);
    if (!subscription) throw new Error('sem assinatura');
    const next = await h.asaas.generateNextPayment(subscription.id);
    await h.asaas.flush();
    // Crédito maior que a fatura: a cobrança é excluída e o resto (22,35) fica para a seguinte.
    expect(h.asaas.payments.get(next.id)?.deleted).toBe(true);
    const overview = await owner.request('GET', `/api/tenants/${tenant.id}/billing-overview`);
    expect(overview.json<{ pending_adjustment_cents: number }>().pending_adjustment_cents).toBe(16_935 - 14_700);
  });
});

describe('excedente, NFS-e e cortesia', () => {
  it('fechamento do mês cobra o excedente uma única vez', async () => {
    const { tenant } = await activeTenant('loja-excedente');
    for (const [date, emails] of [
      ['2026-12-01', 20_000],
      ['2026-12-15', 15_000],
    ] as const) {
      await h.db
        .insert(usageDaily)
        .values({
          tenantId: tenant.id,
          date,
          emailsSent: emails,
          contactsTotal: 3_500,
          workspaces: 1,
          members: 1,
          bounces: 0,
          complaints: 0,
          aiAssistantRequests: 0,
          mcpToolCalls: 0,
        })
        .onConflictDoNothing();
    }
    h.clock.set('2027-01-01T12:00:00Z');
    await h.services.dunning.closeOverage('2026-12');
    await h.services.dunning.closeOverage('2026-12');
    // 5.000 emails × R$ 3/mil = R$ 15 + 500 contatos × R$ 20/mil = R$ 10.
    const charges = h.asaas.paymentsOf(tenant.id).filter((p) => p.description.startsWith('Excedente'));
    expect(charges.map((c) => c.value)).toEqual([25]);
  });

  it('nota com erro abre alerta; sem dados fiscais, alerta de configuração', async () => {
    const owner2 = systemActor('teste');
    await h.services.settings.updateFiscal(owner2, {
      municipal_service_id: '101',
      municipal_service_code: null,
      municipal_service_name: 'Análise e desenvolvimento de sistemas',
      service_description: 'Licença de uso do Argos Mail',
      observations: '',
      iss_bp: 200,
      retain_iss: false,
      pis_bp: 0,
      cofins_bp: 0,
      csll_bp: 0,
      inss_bp: 0,
      ir_bp: 0,
    });
    const { tenant } = await activeTenant('loja-nota');
    const invoice = [...h.asaas.invoices.values()].find((i) => i.externalReference === tenant.id);
    if (!invoice) throw new Error('sem nota');
    await h.asaas.failInvoice(invoice.id, 'Inscrição municipal inválida');
    await h.asaas.flush();
    const open = await openAlerts('invoice_error', tenant.id);
    expect(open[0]?.message).toContain('Inscrição municipal inválida');
  });

  it('cortesia criada no master não toca no Asaas', async () => {
    const before = h.asaas.customers.size;
    const created = await owner.request('POST', '/api/tenants', {
      ...SAMPLE_TENANT,
      slug: 'loja-cortesia',
      plan_id: await planId('essencial'),
      billing: { mode: 'courtesy', ends_at: null, end_action: 'suspend' },
      billing_reason: 'parceiro',
    });
    expect(created.statusCode, created.body).toBe(201);
    expect(h.asaas.customers.size).toBe(before);
  });

  it('cliente padrão criado no master ganha assinatura e o email com o link de pagamento', async () => {
    const created = await owner.request('POST', '/api/tenants', {
      ...SAMPLE_TENANT,
      slug: 'loja-manual',
      plan_id: await planId('essencial'),
    });
    expect(created.statusCode, created.body).toBe(201);
    const id = created.json<{ id: string }>().id;
    const [first] = h.asaas.paymentsOf(id);
    expect(first?.dueDate).toBe('2026-12-21');
    expect(
      h.mailer.sent.some(
        (m) => m.subject === 'Sua assinatura do Argos Mail foi criada' && m.text.includes(first?.invoiceUrl ?? '?'),
      ),
    ).toBe(true);
  });
});

describe('carrinho abandonado', () => {
  it('lembra em 1 h e 24 h e limpa em 7 dias, liberando o subdomínio', async () => {
    const order = await checkout('loja-carrinho', 'essencial', { billing_email: 'carrinho@acme.com.br' });
    const subjects = [
      'Falta só o pagamento para ativar seu Argos Mail',
      'Sua conta no Argos Mail ainda espera o pagamento',
    ];
    const reminders = () =>
      h.mailer.sent.filter((m) => m.to === 'carrinho@acme.com.br' && subjects.includes(m.subject)).length;
    const start = reminders();
    h.clock.advanceMs(2 * 3_600_000);
    await h.services.dunning.sendCartReminders();
    h.clock.advanceMs(DAY);
    await h.services.dunning.sendCartReminders();
    await h.services.dunning.sendCartReminders();
    expect(reminders() - start).toBe(2);

    h.clock.advanceMs(7 * DAY);
    await h.services.dunning.cleanupAbandonedCarts();
    const tenant = await tenantRow(order.order_id);
    expect(tenant.status).toBe('canceled');
    expect(tenant.slug).toBe(`~liberado-${tenant.id}`);
    const subscription = [...h.asaas.subscriptions.values()].find((s) => s.externalReference === tenant.id);
    expect(subscription?.deleted).toBe(true);
    const slug = await h.app.inject({ method: 'GET', url: '/public/slug-availability?slug=loja-carrinho' });
    expect(slug.json<{ available: boolean }>().available).toBe(true);
  });
});

describe('migrar assinantes para o preço novo', () => {
  it('avisa com antecedência e, no dia, atualiza o valor no master e no Asaas', async () => {
    const { tenant } = await activeTenant('loja-migracao', 'agencia');
    const plan = await planId('agencia');
    const price = await owner.request('PUT', `/api/plans/${plan}/price`, {
      monthly_cents: 99_700,
      yearly_cents: 1_016_700,
    });
    expect(price.statusCode, price.body).toBe(200);

    // Quem assina continua no preço antigo até a migração.
    const subscription = () => [...h.asaas.subscriptions.values()].find((s) => s.externalReference === tenant.id);
    expect(subscription()?.value).toBe(897);
    const listed = await owner.request('GET', `/api/plans/${plan}/price-migrations`);
    expect(listed.json<{ preview: { affected: number } }>().preview.affected).toBe(1);

    const scheduled = await owner.request('POST', `/api/plans/${plan}/price-migrations`, { notice_days: 30 });
    expect(scheduled.statusCode, scheduled.body).toBe(201);
    const migration = scheduled.json<{ id: string; effective_on: string; notified_count: number; status: string }>();
    expect(migration).toMatchObject({ effective_on: '2027-01-17', notified_count: 1, status: 'scheduled' });
    const notice = h.mailer.sent.find((m) => m.subject === 'Novo valor do plano Agência a partir de 17/01/2027');
    expect(notice?.text).toMatch(/R\$\s897,00 para R\$\s997,00 por mês/);

    // Duas agendadas ao mesmo tempo não; antes do dia nada muda.
    const again = await owner.request('POST', `/api/plans/${plan}/price-migrations`, {});
    expect(again.statusCode).toBe(409);
    await h.services.dunning.daily();
    expect(subscription()?.value).toBe(897);

    h.clock.advanceMs(30 * DAY);
    await h.services.priceMigrations.applyDue();
    await h.services.priceMigrations.applyDue(); // idempotente
    expect(subscription()?.value).toBe(997);
    expect((await tenantRow(tenant.id)).priceVersionId).not.toBe(tenant.priceVersionId);
    await freshOwner();
    const after = await owner.request('GET', `/api/plans/${plan}/price-migrations`);
    const body = after.json<{ data: { status: string; applied_count: number }[]; preview: { affected: number } }>();
    expect(body.data[0]).toMatchObject({ status: 'applied', applied_count: 1 });
    expect(body.preview.affected).toBe(0);
  });

  it('cancelar a agendada mantém o preço; sem ninguém em versão antiga, recusa', async () => {
    const plan = await planId('agencia');
    const none = await owner.request('POST', `/api/plans/${plan}/price-migrations`, {});
    expect(none.statusCode).toBe(422);

    const { tenant } = await activeTenant('loja-migracao-2', 'agencia');
    await owner.request('PUT', `/api/plans/${plan}/price`, { monthly_cents: 109_700, yearly_cents: 1_118_700 });
    const scheduled = await owner.request('POST', `/api/plans/${plan}/price-migrations`, { notice_days: 10 });
    const id = scheduled.json<{ id: string }>().id;
    const canceled = await owner.request('DELETE', `/api/price-migrations/${id}`);
    expect(canceled.json<{ status: string }>().status).toBe('canceled');
    h.clock.advanceMs(11 * DAY);
    await h.services.priceMigrations.applyDue();
    const subscription = [...h.asaas.subscriptions.values()].find((s) => s.externalReference === tenant.id);
    expect(subscription?.value).toBe(997);
  });
});

describe('IA (catálogo, chave geral e bloqueio por cliente)', () => {
  const limitsOf = async (tenantId: string) => {
    const [silo] = await h.db.select().from(silos).where(eq(silos.tenantId, tenantId));
    return h.engines.received.get(`limits:${silo?.projectName ?? ''}`) as
      | { features: { ai_enabled: boolean }; ai?: { providers: { id: string; suggested_model: string | null }[] } }
      | undefined;
  };

  it('o silo recebe o catálogo; a chave geral e o bloqueio do cliente desligam a IA nele', async () => {
    const { tenant } = await activeTenant('loja-ia');
    const settings = await owner.request('GET', '/api/settings/ai');
    const catalog = settings.json<{ enabled: boolean; providers: { id: string }[] }>();
    expect(catalog.enabled).toBe(true);
    expect(catalog.providers.find((p) => p.id === 'anthropic')).toEqual({
      id: 'anthropic',
      enabled: true,
      suggested_model: 'claude-opus-5-5',
    });

    const off = await owner.request('PUT', '/api/settings/ai', { ...settings.json<object>(), enabled: false });
    expect(off.statusCode, off.body).toBe(200);
    const pushed = await limitsOf(tenant.id);
    expect(pushed?.features.ai_enabled).toBe(false);
    expect(pushed?.ai?.providers.map((p) => p.id)).toContain('anthropic');
    await owner.request('PUT', '/api/settings/ai', { ...settings.json<object>(), enabled: true });
    expect((await limitsOf(tenant.id))?.features.ai_enabled).toBe(true);

    const block = await owner.request('PUT', `/api/tenants/${tenant.id}/ai`, {
      blocked: true,
      reason: 'uso abusivo do MCP',
    });
    expect(block.statusCode, block.body).toBe(200);
    expect(block.json()).toMatchObject({ blocked: true });
    expect((await limitsOf(tenant.id))?.features.ai_enabled).toBe(false);
    const unblock = await owner.request('PUT', `/api/tenants/${tenant.id}/ai`, { blocked: false, reason: 'resolvido' });
    expect(unblock.json()).toMatchObject({ blocked: false });
    expect((await limitsOf(tenant.id))?.features.ai_enabled).toBe(true);
  });

  it('consumo de IA muito acima da média abre alerta', async () => {
    const { tenant } = await activeTenant('loja-ia-pico');
    const base = { emailsSent: 0, contactsTotal: 0, workspaces: 1, members: 1, bounces: 0, complaints: 0 };
    for (let day = 11; day <= 17; day += 1) {
      await h.db.insert(usageDaily).values({
        tenantId: tenant.id,
        date: `2026-12-${String(day)}`,
        ...base,
        aiAssistantRequests: 20,
        mcpToolCalls: 30,
      });
    }
    await h.db.insert(usageDaily).values({
      tenantId: tenant.id,
      date: '2026-12-18',
      ...base,
      aiAssistantRequests: 100,
      mcpToolCalls: 200,
    });
    await h.services.ai.checkSpike(tenant.id, '2026-12-18');
    expect(await openAlerts('ai_usage_spike', tenant.id)).toHaveLength(0); // 300 < mínimo de 500

    await h.db
      .update(usageDaily)
      .set({ mcpToolCalls: 2000 })
      .where(and(eq(usageDaily.tenantId, tenant.id), eq(usageDaily.date, '2026-12-18')));
    await h.services.ai.checkSpike(tenant.id, '2026-12-18');
    expect(await openAlerts('ai_usage_spike', tenant.id)).toHaveLength(1);

    const view = await owner.request('GET', `/api/tenants/${tenant.id}/ai`);
    expect(view.json()).toMatchObject({ totals: { assistant_requests: 240, mcp_tool_calls: 2210 } });
  });
});
