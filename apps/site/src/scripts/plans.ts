/** Página de planos: lista os planos públicos do master, com alternância mensal/anual. */
import { formatBRL } from '@argos/shared/money';
import { api, type BillingCycle, type PublicPlan } from '../lib/api.ts';
import { limitLabel, priceLabel, yearlySavingsPercent } from '../lib/checkout.ts';
import { byId, h } from './dom.ts';

const ROWS: { label: string; value: (plan: PublicPlan) => string }[] = [
  { label: 'Contatos', value: (p) => limitLabel(p.limits.contacts) },
  { label: 'Emails por mês', value: (p) => limitLabel(p.limits.emails_per_month) },
  { label: 'Workspaces', value: (p) => limitLabel(p.limits.workspaces) },
  { label: 'Membros', value: (p) => limitLabel(p.limits.members) },
  { label: 'Domínios de envio', value: (p) => limitLabel(p.limits.sending_domains) },
  { label: 'Automações ativas', value: (p) => limitLabel(p.limits.active_automations) },
  { label: 'Webhooks', value: (p) => limitLabel(p.limits.webhook_endpoints) },
  { label: 'Histórico de mensagens', value: (p) => limitLabel(p.limits.message_retention_days, ' dias') },
  {
    label: 'Arquivos',
    value: (p) => {
      const mb = p.limits.file_storage_mb;
      if (mb === null || mb === undefined) return 'Ilimitado';
      return mb >= 1024 ? `${(mb / 1024).toLocaleString('pt-BR')} GB` : `${mb.toLocaleString('pt-BR')} MB`;
    },
  },
  { label: 'Teste A/B', value: (p) => (p.features.ab_testing ? 'Sim' : '—') },
  { label: 'IA (MCP + sua chave)', value: (p) => (p.features.ai_enabled ? 'Sim' : '—') },
  { label: 'Domínio próprio no console', value: (p) => (p.features.custom_console_domain ? 'Sim' : '—') },
  { label: 'Marca própria', value: (p) => (p.features.white_label ? 'Sim' : '—') },
  { label: 'Selo "Enviado com Argos Mail"', value: (p) => (p.features.powered_by_badge ? 'Sim' : 'Não') },
  { label: 'Suporte prioritário', value: (p) => (p.features.priority_support ? 'Sim' : '—') },
  {
    label: 'Excedente',
    value: (p) =>
      p.overage
        ? `${formatBRL(p.overage.per_thousand_emails_cents)} por mil emails · ${formatBRL(p.overage.per_thousand_contacts_cents)} por mil contatos`
        : 'Limite rígido',
  },
];

function planCard(plan: PublicPlan, cycle: BillingCycle): HTMLElement {
  const savings = yearlySavingsPercent(plan);
  const [amount, unit] = priceLabel(plan, cycle).split('/');
  return h(
    'article',
    { class: plan.highlighted ? 'plan highlighted' : 'plan', 'data-plan': plan.slug },
    plan.highlighted && h('span', { class: 'badge' }, 'Mais popular'),
    h('h3', {}, plan.name),
    h('p', { class: 'muted' }, plan.description),
    h('div', { class: 'price' }, amount ?? '', h('small', {}, ` /${unit ?? ''}`)),
    cycle === 'yearly' && savings > 0 && h('p', { class: 'muted' }, `Economize ${String(savings)}% no anual`),
    plan.trial_days > 0 && h('p', { class: 'muted' }, `${String(plan.trial_days)} dias de teste grátis`),
    h('ul', {}, ...plan.benefits.map((benefit) => h('li', {}, benefit))),
    h(
      'a',
      {
        class: plan.highlighted ? 'button' : 'button secondary',
        href: `/assinar/?plano=${encodeURIComponent(plan.slug)}&ciclo=${cycle}`,
      },
      `Assinar o ${plan.name}`,
    ),
  );
}

function compareTable(plans: PublicPlan[]): HTMLElement {
  return h(
    'table',
    { class: 'compare' },
    h(
      'thead',
      {},
      h('tr', {}, h('th', { scope: 'col' }, 'Recurso'), ...plans.map((p) => h('th', { scope: 'col' }, p.name))),
    ),
    h(
      'tbody',
      {},
      ...ROWS.map((row) =>
        h('tr', {}, h('th', { scope: 'row' }, row.label), ...plans.map((plan) => h('td', {}, row.value(plan)))),
      ),
    ),
  );
}

async function start(): Promise<void> {
  const list = byId('plan-list');
  const compare = byId('plan-compare');
  const buttons = [...document.querySelectorAll<HTMLButtonElement>('[data-cycle]')];
  let cycle: BillingCycle = new URLSearchParams(location.search).get('ciclo') === 'yearly' ? 'yearly' : 'monthly';
  let plans: PublicPlan[] = [];

  const render = () => {
    for (const button of buttons) button.setAttribute('aria-pressed', String(button.dataset.cycle === cycle));
    list.replaceChildren(...plans.map((plan) => planCard(plan, cycle)));
  };

  for (const button of buttons) {
    button.addEventListener('click', () => {
      cycle = button.dataset.cycle === 'yearly' ? 'yearly' : 'monthly';
      render();
    });
  }

  try {
    plans = await api.plans();
  } catch {
    list.replaceChildren(
      h(
        'p',
        { class: 'notice error' },
        'Não conseguimos carregar os planos agora. Atualize a página em instantes ou fale com a gente.',
      ),
    );
    return;
  }
  if (plans.length === 0) {
    list.replaceChildren(h('p', { class: 'notice' }, 'Nenhum plano disponível no momento. Fale com a gente.'));
    return;
  }
  render();
  compare.replaceChildren(h('h2', {}, 'Compare os planos'), h('div', { class: 'table-scroll' }, compareTable(plans)));
}

void start();
