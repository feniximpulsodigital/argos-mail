/**
 * Emails de sistema do silo: código de acesso, convite de membro, confirmação de inscrição (double
 * opt-in) e aviso de limite do plano. Saem pelo adaptador de envio (SMTP/Mailpit em dev; SES da
 * plataforma em produção, Fase 5) no fluxo transacional do tenant. Textos originais do Argos Mail.
 */
import type { SendingAdapter } from '@argos/email';

export interface SystemEmail {
  to: string;
  subject: string;
  text: string;
  html: string;
}

const escapeHtml = (value: string) =>
  value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

function compose(
  to: string,
  subject: string,
  paragraphs: readonly string[],
  button?: { label: string; url: string },
  code?: string,
): SystemEmail {
  const text = [
    ...paragraphs.flatMap((p) => [p, '']),
    ...(code ? [code, ''] : []),
    ...(button ? [`${button.label}: ${button.url}`, ''] : []),
    'Argos Mail',
  ].join('\n');
  const html = `<!doctype html><html lang="pt-BR"><body style="font-family:system-ui,sans-serif;color:#0f172a;max-width:36rem">
${paragraphs.map((p) => `<p>${escapeHtml(p)}</p>`).join('\n')}
${code ? `<p style="font-size:28px;letter-spacing:6px;font-weight:700">${escapeHtml(code)}</p>` : ''}
${
  button
    ? `<p><a href="${escapeHtml(button.url)}" style="display:inline-block;background:#4f46e5;color:#fff;padding:10px 18px;border-radius:6px;text-decoration:none">${escapeHtml(button.label)}</a></p>`
    : ''
}
<p style="color:#64748b">Argos Mail</p></body></html>`;
  return { to, subject, text, html };
}

export const systemEmails = {
  loginCode: (to: string, code: string, minutes: number) =>
    compose(
      to,
      `Seu código de acesso: ${code}`,
      [
        'Use o código abaixo para entrar no console do Argos Mail.',
        `Ele vale por ${String(minutes)} minutos. Se não foi você, ignore este email.`,
      ],
      undefined,
      code,
    ),
  invite: (to: string, input: { inviter: string; account: string; url: string }) =>
    compose(
      to,
      `Convite para a conta ${input.account} no Argos Mail`,
      [
        `${input.inviter} convidou você para a conta ${input.account} no Argos Mail.`,
        'Defina sua senha pelo link abaixo para entrar. O link vale por 7 dias.',
      ],
      { label: 'Aceitar o convite', url: input.url },
    ),
  confirmSubscription: (to: string, input: { listName: string; sender: string; url: string }) =>
    compose(
      to,
      `Confirme sua inscrição: ${input.listName}`,
      [
        `Recebemos um pedido para inscrever este email na lista "${input.listName}" de ${input.sender}.`,
        'Para confirmar, use o botão abaixo. Se não foi você, é só ignorar: nada acontece sem a sua confirmação.',
      ],
      { label: 'Confirmar inscrição', url: input.url },
    ),
  limitWarning: (to: string, input: { resource: string; percent: number; used: number; limit: number; url: string }) =>
    compose(
      to,
      input.percent >= 100
        ? `Você atingiu o limite de ${input.resource} do seu plano`
        : `Você já usou ${String(input.percent)}% do limite de ${input.resource}`,
      [
        `Sua conta está usando ${input.used.toLocaleString('pt-BR')} de ${input.limit.toLocaleString('pt-BR')} ${input.resource} do plano.`,
        input.percent >= 100
          ? 'Dependendo do plano, o que passar do limite é cobrado como excedente ou fica bloqueado. Para crescer sem interrupção, troque de plano no console.'
          : 'Se precisar de mais, você pode trocar de plano a qualquer momento no console.',
      ],
      { label: 'Ver plano e uso', url: input.url },
    ),
  domainVerified: (to: string, input: { domain: string; url: string }) =>
    compose(
      to,
      `Pronto: o domínio ${input.domain} já pode enviar emails`,
      [
        `Os registros de DNS de ${input.domain} foram conferidos e estão corretos.`,
        'Agora cadastre os remetentes (por exemplo contato@ ou newsletter@) e faça um envio de teste.',
      ],
      { label: 'Cadastrar remetentes', url: input.url },
    ),
  dnsInstructions: (
    to: string,
    input: {
      domain: string;
      requester: string;
      records: readonly { type: string; name: string; value: string; priority?: number | undefined }[];
    },
  ) =>
    compose(to, `Registros de DNS para enviar emails com ${input.domain}`, [
      `${input.requester} pediu para adicionar os registros abaixo no DNS de ${input.domain}, para enviar emails pelo Argos Mail.`,
      'Eles não mudam o recebimento de email do domínio: o MAIL FROM fica num subdomínio próprio.',
      ...input.records.map(
        (record) =>
          `${record.type} · ${record.name} → ${record.priority !== undefined ? `${String(record.priority)} ` : ''}${record.value}`,
      ),
      'Depois de publicados, a verificação é automática (pode levar de alguns minutos a algumas horas).',
    ]),
};

export interface SystemMailer {
  send(email: SystemEmail): Promise<void>;
}

/** Envia pelo adaptador de envio no fluxo transacional do tenant. */
export class AdapterSystemMailer implements SystemMailer {
  readonly #adapter: SendingAdapter;
  readonly #from: { email: string; name: string };
  readonly #tenantId: string;

  constructor(adapter: SendingAdapter, from: { email: string; name: string }, tenantId: string) {
    this.#adapter = adapter;
    this.#from = from;
    this.#tenantId = tenantId;
  }

  async send(email: SystemEmail): Promise<void> {
    await this.#adapter.send(
      { from: this.#from, to: [{ email: email.to }], subject: email.subject, text: email.text, html: email.html },
      { tenantId: this.#tenantId, stream: 'transactional' },
    );
  }
}

/** Produção: o master envia com a identidade da plataforma (o silo não tem credencial para ela). */
export class MasterRelaySystemMailer implements SystemMailer {
  readonly #master: { sendSystemEmail(email: SystemEmail): Promise<void> };

  constructor(master: { sendSystemEmail(email: SystemEmail): Promise<void> }) {
    this.#master = master;
  }

  send(email: SystemEmail): Promise<void> {
    return this.#master.sendSystemEmail(email);
  }
}

/** Em memória (testes). */
export class MemorySystemMailer implements SystemMailer {
  readonly sent: SystemEmail[] = [];

  send(email: SystemEmail): Promise<void> {
    this.sent.push(email);
    return Promise.resolve();
  }
}

/** Sem adaptador configurado: não envia (o console mostra o link quando possível). */
export class NullSystemMailer implements SystemMailer {
  send(): Promise<void> {
    return Promise.resolve();
  }
}
