/**
 * Emails de cobrança da plataforma (régua da seção 4.4, carrinho abandonado e troca de plano).
 * Textos originais do Argos Mail. Todo email de vencimento avisa, em destaque, que a suspensão
 * também para o email transacional (risco 5 do PLANO.md).
 */
import { formatBRL, type Cents } from '@argos/shared/money';
import type { PlatformEmail } from '../mail/mailer.ts';

const escapeHtml = (value: string) =>
  value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

const TRANSACTIONAL_WARNING =
  'Atenção: com a conta suspensa, todos os envios param, inclusive os emails transacionais do seu sistema ' +
  '(recuperação de senha, confirmações de pedido). Pague até o vencimento para evitar a interrupção.';

interface Block {
  paragraphs: readonly string[];
  button?: { label: string; url: string } | undefined;
  warning?: string | undefined;
}

function compose(to: string, subject: string, greeting: string, block: Block): PlatformEmail {
  const text = [
    greeting,
    '',
    ...block.paragraphs.flatMap((p) => [p, '']),
    ...(block.button ? [`${block.button.label}: ${block.button.url}`, ''] : []),
    ...(block.warning ? [block.warning, ''] : []),
    'Equipe Argos Mail',
  ].join('\n');
  const html = `<!doctype html><html lang="pt-BR"><body style="font-family:system-ui,sans-serif;color:#0f172a;max-width:36rem">
<p>${escapeHtml(greeting)}</p>
${block.paragraphs.map((p) => `<p>${escapeHtml(p)}</p>`).join('\n')}
${
  block.button
    ? `<p><a href="${escapeHtml(block.button.url)}" style="display:inline-block;background:#4f46e5;color:#fff;padding:10px 18px;border-radius:6px;text-decoration:none">${escapeHtml(block.button.label)}</a></p>`
    : ''
}
${block.warning ? `<p style="background:#fef3c7;border:1px solid #f59e0b;padding:10px 12px;border-radius:6px"><strong>${escapeHtml(block.warning)}</strong></p>` : ''}
<p>Equipe Argos Mail</p></body></html>`;
  return { to, subject, text, html };
}

export interface PaymentInfo {
  to: string;
  name: string;
  company: string;
  amountCents: Cents;
  dueDate: string;
  paymentUrl: string;
}

const brDate = (iso: string) => iso.split('-').reverse().join('/');

export function firstPaymentEmail(p: PaymentInfo): PlatformEmail {
  return compose(p.to, 'Sua assinatura do Argos Mail foi criada', `Olá, ${p.name}!`, {
    paragraphs: [
      `Criamos a assinatura da ${p.company} no Argos Mail. A primeira cobrança, de ${formatBRL(p.amountCents)}, vence em ${brDate(p.dueDate)}.`,
      'Assim que o pagamento for confirmado, preparamos sua conta e enviamos o acesso por email.',
    ],
    button: { label: 'Pagar com PIX, boleto ou cartão', url: p.paymentUrl },
  });
}

export function dueReminderEmail(p: PaymentInfo, when: 'd-3' | 'd0'): PlatformEmail {
  const subject = when === 'd0' ? 'Sua fatura do Argos Mail vence hoje' : 'Sua fatura do Argos Mail vence em 3 dias';
  return compose(p.to, subject, `Olá, ${p.name}!`, {
    paragraphs: [
      `A fatura de ${formatBRL(p.amountCents)} da ${p.company} vence ${when === 'd0' ? 'hoje' : `em ${brDate(p.dueDate)}`}.`,
      'Depois do vencimento a conta é suspensa até o pagamento. Pagou? Pode ignorar este aviso.',
    ],
    button: { label: 'Pagar agora', url: p.paymentUrl },
    warning: TRANSACTIONAL_WARNING,
  });
}

export function suspendedEmail(p: PaymentInfo, weekly: boolean): PlatformEmail {
  return compose(
    p.to,
    weekly
      ? 'Sua conta no Argos Mail continua suspensa'
      : 'Sua conta no Argos Mail foi suspensa por falta de pagamento',
    `Olá, ${p.name}!`,
    {
      paragraphs: [
        `A fatura de ${formatBRL(p.amountCents)} da ${p.company}, vencida em ${brDate(p.dueDate)}, ainda está em aberto.`,
        'Com a conta suspensa, campanhas, automações e emails transacionais estão parados. Nada foi apagado: tudo volta a funcionar na hora em que o pagamento for confirmado.',
      ],
      button: { label: 'Pagar e reativar', url: p.paymentUrl },
    },
  );
}

export function reactivatedEmail(input: {
  to: string;
  name: string;
  company: string;
  consoleUrl: string | null;
}): PlatformEmail {
  return compose(input.to, 'Pagamento confirmado: sua conta voltou', `Olá, ${input.name}!`, {
    paragraphs: [
      `Recebemos o pagamento da ${input.company}. A conta foi reativada e os envios voltaram de onde pararam.`,
    ],
    button: input.consoleUrl ? { label: 'Abrir o console', url: input.consoleUrl } : undefined,
  });
}

export function paymentConfirmedEmail(input: { to: string; name: string; company: string }): PlatformEmail {
  return compose(input.to, 'Pagamento confirmado: estamos preparando sua conta', `Olá, ${input.name}!`, {
    paragraphs: [
      `Recebemos o primeiro pagamento da ${input.company}. Estamos preparando sua conta agora; em poucos minutos você recebe o email de acesso.`,
    ],
  });
}

export function cartReminderEmail(input: PaymentInfo, attempt: 1 | 2): PlatformEmail {
  return compose(
    input.to,
    attempt === 1
      ? 'Falta só o pagamento para ativar seu Argos Mail'
      : 'Sua conta no Argos Mail ainda espera o pagamento',
    `Olá, ${input.name}!`,
    {
      paragraphs: [
        `O cadastro da ${input.company} está pronto. Assim que o pagamento de ${formatBRL(input.amountCents)} for confirmado, a conta é criada automaticamente.`,
        attempt === 2 ? 'O pedido fica reservado por 7 dias; depois disso o subdomínio é liberado.' : '',
      ].filter(Boolean),
      button: { label: 'Concluir o pagamento', url: input.paymentUrl },
    },
  );
}

export function courtesyEndedEmail(input: {
  to: string;
  name: string;
  company: string;
  action: 'convert' | 'suspend';
  paymentUrl?: string | undefined;
  amountCents?: Cents | undefined;
  dueDate?: string | undefined;
}): PlatformEmail {
  const convert = input.action === 'convert';
  return compose(input.to, 'O período de cortesia do Argos Mail terminou', `Olá, ${input.name}!`, {
    paragraphs: convert
      ? [
          `A cortesia da ${input.company} terminou e a conta passou para o plano normal.`,
          `A primeira cobrança, de ${formatBRL(input.amountCents ?? 0)}, vence em ${brDate(input.dueDate ?? '')}.`,
        ]
      : [
          `A cortesia da ${input.company} terminou e a conta foi suspensa. Fale com a gente para continuar usando o Argos Mail.`,
        ],
    button: convert && input.paymentUrl ? { label: 'Pagar', url: input.paymentUrl } : undefined,
    warning: convert ? TRANSACTIONAL_WARNING : undefined,
  });
}

export function upgradeChargeEmail(p: PaymentInfo & { planName: string }): PlatformEmail {
  return compose(p.to, `Troca para o plano ${p.planName}`, `Olá, ${p.name}!`, {
    paragraphs: [
      `Os limites do plano ${p.planName} já estão liberados para a ${p.company}.`,
      `Geramos uma cobrança de ${formatBRL(p.amountCents)} pela diferença proporcional até o fim do ciclo atual, com vencimento em ${brDate(p.dueDate)}. A partir do próximo ciclo a assinatura já vem com o valor novo.`,
    ],
    button: { label: 'Pagar a diferença', url: p.paymentUrl },
    warning: TRANSACTIONAL_WARNING,
  });
}

export function overageChargeEmail(p: PaymentInfo & { month: string; detail: string }): PlatformEmail {
  return compose(p.to, `Excedente de uso de ${p.month}`, `Olá, ${p.name}!`, {
    paragraphs: [
      `No mês de ${p.month}, a ${p.company} passou dos limites do plano: ${p.detail}.`,
      `A cobrança do excedente, de ${formatBRL(p.amountCents)}, vence em ${brDate(p.dueDate)}.`,
    ],
    button: { label: 'Pagar', url: p.paymentUrl },
    warning: TRANSACTIONAL_WARNING,
  });
}

export function priceChangeNoticeEmail(input: {
  to: string;
  name: string;
  company: string;
  planName: string;
  cycle: 'monthly' | 'yearly';
  oldValueCents: Cents;
  newValueCents: Cents;
  effectiveOn: string;
}): PlatformEmail {
  const per = input.cycle === 'yearly' ? 'por ano' : 'por mês';
  return compose(
    input.to,
    `Novo valor do plano ${input.planName} a partir de ${brDate(input.effectiveOn)}`,
    `Olá, ${input.name}!`,
    {
      paragraphs: [
        `A partir de ${brDate(input.effectiveOn)}, a assinatura da ${input.company} no plano ${input.planName} passa de ${formatBRL(input.oldValueCents)} para ${formatBRL(input.newValueCents)} ${per}.`,
        'As faturas geradas a partir dessa data já vêm com o novo valor. Nada muda nos recursos e limites do seu plano.',
        'Se preferir, você pode trocar de plano ou cancelar antes dessa data. Qualquer dúvida, é só responder este email.',
      ],
    },
  );
}
