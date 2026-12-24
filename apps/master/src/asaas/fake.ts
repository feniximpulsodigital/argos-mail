/**
 * Asaas de mentira, em memória, atrás de um `fetch` (testes de integração) ou de um servidor HTTP
 * (`fake-server.ts`, E2E). Implementa os endpoints de docs/integracoes/asaas.md no mesmo formato e
 * dispara webhooks com o `asaas-access-token` configurado. Nunca vai para produção (fora do build).
 */
import { addMonthsClamped } from '@argos/shared/billing';
import { addDays, toCalendarDate, type CalendarDate, type Clock } from '@argos/shared/dates';

type Json = Record<string, unknown>;

interface FakeCustomer extends Json {
  id: string;
  name: string;
  cpfCnpj: string;
  email: string;
  externalReference: string | null;
  deleted: boolean;
}

interface FakeSubscription extends Json {
  id: string;
  customer: string;
  value: number;
  cycle: 'MONTHLY' | 'YEARLY';
  nextDueDate: string;
  status: 'ACTIVE' | 'INACTIVE' | 'EXPIRED';
  description: string;
  externalReference: string | null;
  deleted: boolean;
  successUrl: string | null;
}

interface FakePayment extends Json {
  id: string;
  customer: string;
  subscription: string | null;
  value: number;
  status: string;
  dueDate: string;
  billingType: string;
  description: string;
  externalReference: string | null;
  invoiceUrl: string;
  bankSlipUrl: string;
  paymentDate: string | null;
  clientPaymentDate: string | null;
  deleted: boolean;
}

interface FakeInvoice extends Json {
  id: string;
  payment: string | null;
  status: string;
  value: number;
  number: string | null;
  pdfUrl: string | null;
  xmlUrl: string | null;
  statusDescription: string | null;
  externalReference: string | null;
}

interface FakeWebhook extends Json {
  id: string;
  name: string;
  url: string;
  email: string;
  enabled: boolean;
  interrupted: boolean;
  authToken: string;
  events: string[];
  penalizedRequestsCount: number;
}

export interface FakeAsaasEvent {
  id: string;
  event: string;
  body: Json;
}

export interface FakeAsaasOptions {
  /** Base pública do fake (links de fatura). */
  publicBaseUrl: string;
  apiKey: string;
  clock: Clock;
  /** Entrega do webhook; padrão: `fetch` para a URL cadastrada. */
  deliver?: (url: string, body: string, headers: Record<string, string>) => Promise<number>;
  /** Não entregar webhooks sozinho (o teste chama `flush`). */
  manualDelivery?: boolean;
}

/** Campo de texto do corpo (ausente ou de outro tipo vira texto vazio). */
const str = (value: unknown): string => (typeof value === 'string' ? value : '');

const notFound = () =>
  Response.json({ errors: [{ code: 'not_found', description: 'não encontrado' }] }, { status: 404 });
const badRequest = (description: string) =>
  Response.json({ errors: [{ code: 'invalid', description }] }, { status: 400 });

export class FakeAsaas {
  readonly customers = new Map<string, FakeCustomer>();
  readonly subscriptions = new Map<string, FakeSubscription>();
  readonly payments = new Map<string, FakePayment>();
  readonly invoices = new Map<string, FakeInvoice>();
  readonly webhooks = new Map<string, FakeWebhook>();
  readonly invoiceSettings = new Map<string, Json>();
  /** Todos os eventos gerados, em ordem (para reentregar um evento nos testes). */
  readonly events: FakeAsaasEvent[] = [];
  /** Eventos ainda não entregues (com `manualDelivery`). */
  readonly outbox: FakeAsaasEvent[] = [];
  /** Requisições recebidas: `MÉTODO /caminho`. */
  readonly requests: string[] = [];
  /** Força falha HTTP na próxima chamada a um caminho (`MÉTODO /caminho` → status). */
  readonly failNext = new Map<string, number>();

  readonly #options: FakeAsaasOptions;
  #seq = 0;

  constructor(options: FakeAsaasOptions) {
    this.#options = options;
  }

  #id(prefix: string): string {
    this.#seq += 1;
    return `${prefix}_${String(this.#seq).padStart(6, '0')}`;
  }

  #today(): CalendarDate {
    return toCalendarDate(this.#options.clock.now());
  }

  // -------------------------------------------------------------------------------------------
  // Controle (testes e página de pagamento simulada)

  /** Paga uma cobrança (PIX: `RECEIVED`; cartão: `CONFIRMED`) e autoriza as notas ligadas a ela. */
  async pay(paymentId: string, method: 'PIX' | 'CREDIT_CARD' = 'PIX'): Promise<void> {
    const payment = this.payments.get(paymentId);
    if (!payment) throw new Error(`cobrança ${paymentId} não existe no fake`);
    payment.billingType = method;
    payment.status = method === 'PIX' ? 'RECEIVED' : 'CONFIRMED';
    payment.paymentDate = this.#today();
    payment.clientPaymentDate = this.#today();
    await this.#emit(method === 'PIX' ? 'PAYMENT_RECEIVED' : 'PAYMENT_CONFIRMED', { payment: { ...payment } });

    if (payment.subscription && this.invoiceSettings.has(payment.subscription)) {
      const invoice = this.#newInvoice(payment.id, payment.value, payment.externalReference);
      await this.#emit('INVOICE_CREATED', { invoice: { ...invoice } });
    }
    for (const invoice of this.invoices.values()) {
      if (invoice.payment === payment.id && invoice.status === 'SCHEDULED') {
        invoice.status = 'AUTHORIZED';
        invoice.number = String(this.#seq);
        invoice.pdfUrl = `${this.#options.publicBaseUrl}/nfse/${invoice.id}.pdf`;
        invoice.xmlUrl = `${this.#options.publicBaseUrl}/nfse/${invoice.id}.xml`;
        await this.#emit('INVOICE_AUTHORIZED', { invoice: { ...invoice } });
      }
    }
  }

  /** Marca uma cobrança como vencida (o Asaas faz isso no dia seguinte ao vencimento). */
  async overdue(paymentId: string): Promise<void> {
    const payment = this.payments.get(paymentId);
    if (!payment) throw new Error(`cobrança ${paymentId} não existe no fake`);
    payment.status = 'OVERDUE';
    await this.#emit('PAYMENT_OVERDUE', { payment: { ...payment } });
  }

  /** Gera a próxima cobrança da assinatura, como o Asaas faz antes do vencimento. */
  async generateNextPayment(subscriptionId: string): Promise<FakePayment> {
    const subscription = this.subscriptions.get(subscriptionId);
    if (!subscription) throw new Error(`assinatura ${subscriptionId} não existe no fake`);
    return this.#subscriptionPayment(subscription);
  }

  /** Muda o status de uma cobrança sem emitir evento (simula webhook perdido, para a reconciliação). */
  setStatusSilently(paymentId: string, status: string): void {
    const payment = this.payments.get(paymentId);
    if (!payment) throw new Error(`cobrança ${paymentId} não existe no fake`);
    payment.status = status;
    if (status === 'RECEIVED' || status === 'CONFIRMED') payment.paymentDate = this.#today();
  }

  /** Falha de uma NFS-e (alerta no master). */
  async failInvoice(invoiceId: string, description: string): Promise<void> {
    const invoice = this.invoices.get(invoiceId);
    if (!invoice) throw new Error(`nota ${invoiceId} não existe no fake`);
    invoice.status = 'ERROR';
    invoice.statusDescription = description;
    await this.#emit('INVOICE_ERROR', { invoice: { ...invoice } });
  }

  /** Reentrega um evento já entregue (o Asaas entrega "pelo menos uma vez"). */
  async redeliver(eventId: string): Promise<number[]> {
    const event = this.events.find((e) => e.id === eventId);
    if (!event) throw new Error(`evento ${eventId} não existe no fake`);
    return this.#deliver(event);
  }

  /** Entrega o que está na `outbox` (com `manualDelivery`). */
  async flush(): Promise<void> {
    while (this.outbox.length > 0) {
      const event = this.outbox.shift();
      if (event) await this.#deliver(event);
    }
  }

  paymentsOf(externalReference: string): FakePayment[] {
    return [...this.payments.values()].filter((p) => p.externalReference === externalReference && !p.deleted);
  }

  async #emit(event: string, resource: Json): Promise<void> {
    const entry: FakeAsaasEvent = {
      id: this.#id('evt'),
      event,
      body: { event, dateCreated: this.#options.clock.now().toISOString(), account: { id: 'acc_fake' }, ...resource },
    };
    entry.body = { id: entry.id, ...entry.body };
    this.events.push(entry);
    if (this.#options.manualDelivery) this.outbox.push(entry);
    else await this.#deliver(entry);
  }

  async #deliver(event: FakeAsaasEvent): Promise<number[]> {
    const deliver =
      this.#options.deliver ??
      (async (url: string, body: string, headers: Record<string, string>) =>
        (await fetch(url, { method: 'POST', body, headers })).status);
    const statuses: number[] = [];
    for (const webhook of this.webhooks.values()) {
      if (!webhook.enabled || webhook.interrupted || !webhook.events.includes(event.event)) continue;
      const status = await deliver(webhook.url, JSON.stringify(event.body), {
        'content-type': 'application/json',
        'asaas-access-token': webhook.authToken,
      }).catch(() => 0);
      if (status !== 200) webhook.penalizedRequestsCount += 1;
      statuses.push(status);
    }
    return statuses;
  }

  async #subscriptionPayment(subscription: FakeSubscription): Promise<FakePayment> {
    const payment = this.#newPayment({
      customer: subscription.customer,
      subscription: subscription.id,
      value: subscription.value,
      dueDate: subscription.nextDueDate,
      description: subscription.description,
      externalReference: subscription.externalReference,
    });
    subscription.nextDueDate = addMonthsClamped(
      subscription.nextDueDate as CalendarDate,
      subscription.cycle === 'MONTHLY' ? 1 : 12,
    );
    await this.#emit('PAYMENT_CREATED', { payment: { ...payment } });
    return payment;
  }

  #newPayment(input: {
    customer: string;
    subscription: string | null;
    value: number;
    dueDate: string;
    description: string;
    externalReference: string | null;
  }): FakePayment {
    const id = this.#id('pay');
    const payment: FakePayment = {
      ...input,
      id,
      status: 'PENDING',
      billingType: 'UNDEFINED',
      invoiceUrl: `${this.#options.publicBaseUrl}/i/${id}`,
      bankSlipUrl: `${this.#options.publicBaseUrl}/b/${id}.pdf`,
      paymentDate: null,
      clientPaymentDate: null,
      deleted: false,
    };
    this.payments.set(id, payment);
    return payment;
  }

  #newInvoice(paymentId: string | null, value: number, externalReference: string | null): FakeInvoice {
    const invoice: FakeInvoice = {
      id: this.#id('inv'),
      payment: paymentId,
      status: 'SCHEDULED',
      value,
      number: null,
      pdfUrl: null,
      xmlUrl: null,
      statusDescription: null,
      externalReference,
    };
    this.invoices.set(invoice.id, invoice);
    return invoice;
  }

  // -------------------------------------------------------------------------------------------
  // HTTP

  fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    const method = request.method.toUpperCase();
    const rawBody = method === 'GET' || method === 'DELETE' ? '' : await request.text();
    return this.handle(method, url, rawBody, request.headers);
  };

  async handle(method: string, url: URL, rawBody: string, headers: Headers): Promise<Response> {
    const path = url.pathname.replace(/^\/v3/, '');

    // Página de pagamento simulada (o invoiceUrl): sem chave de API, como a fatura real.
    const page = /^\/i\/([\w-]+)(\/pay)?$/.exec(url.pathname);
    if (page?.[1]) return this.#invoicePage(method, page[1], page[2] === '/pay');

    this.requests.push(`${method} ${path}`);
    if (headers.get('access_token') !== this.#options.apiKey) {
      return Response.json(
        { errors: [{ code: 'invalid_access_token', description: 'chave inválida' }] },
        { status: 401 },
      );
    }
    const forced = this.failNext.get(`${method} ${path.split('?')[0] ?? ''}`);
    if (forced) {
      this.failNext.delete(`${method} ${path.split('?')[0] ?? ''}`);
      return Response.json({ errors: [{ code: 'forced', description: 'falha simulada' }] }, { status: forced });
    }
    const body = (rawBody ? JSON.parse(rawBody) : {}) as Json;
    const q = url.searchParams;
    let m: RegExpExecArray | null;

    if (method === 'GET' && path === '/customers') {
      const data = [...this.customers.values()].filter(
        (c) =>
          !c.deleted &&
          (!q.get('cpfCnpj') || c.cpfCnpj === q.get('cpfCnpj')) &&
          (!q.get('externalReference') || c.externalReference === q.get('externalReference')),
      );
      return list(data);
    }
    if (method === 'POST' && path === '/customers') {
      if (typeof body['name'] !== 'string' || typeof body['cpfCnpj'] !== 'string') return badRequest('name e cpfCnpj');
      const customer: FakeCustomer = {
        ...body,
        id: this.#id('cus'),
        name: body['name'],
        cpfCnpj: body['cpfCnpj'],
        email: typeof body['email'] === 'string' ? body['email'] : '',
        externalReference: typeof body['externalReference'] === 'string' ? body['externalReference'] : null,
        deleted: false,
      };
      this.customers.set(customer.id, customer);
      return Response.json(customer);
    }

    if (method === 'POST' && path === '/subscriptions') {
      for (const field of ['customer', 'billingType', 'value', 'nextDueDate', 'cycle']) {
        if (body[field] === undefined) return badRequest(`${field} obrigatório`);
      }
      if (!this.customers.has(String(body['customer']))) return badRequest('cliente inexistente');
      const callback = body['callback'] as { successUrl?: string } | undefined;
      const subscription: FakeSubscription = {
        id: this.#id('sub'),
        customer: String(body['customer']),
        value: Number(body['value']),
        cycle: body['cycle'] === 'YEARLY' ? 'YEARLY' : 'MONTHLY',
        nextDueDate: String(body['nextDueDate']),
        status: 'ACTIVE',
        description: str(body['description']),
        externalReference: typeof body['externalReference'] === 'string' ? body['externalReference'] : null,
        deleted: false,
        successUrl: callback?.successUrl ?? null,
      };
      this.subscriptions.set(subscription.id, subscription);
      const snapshot = { ...subscription };
      // A primeira cobrança nasce junto (o link dela é o "pagar agora" do checkout).
      await this.#subscriptionPayment(subscription);
      return Response.json(snapshot);
    }
    if ((m = /^\/subscriptions\/([\w-]+)$/.exec(path))) {
      const subscription = this.subscriptions.get(m[1] ?? '');
      if (!subscription || subscription.deleted) return notFound();
      if (method === 'GET') return Response.json(subscription);
      if (method === 'PUT') {
        if (body['value'] !== undefined) subscription.value = Number(body['value']);
        if (body['cycle'] === 'MONTHLY' || body['cycle'] === 'YEARLY') subscription.cycle = body['cycle'];
        if (typeof body['nextDueDate'] === 'string') subscription.nextDueDate = body['nextDueDate'];
        if (typeof body['description'] === 'string') subscription.description = body['description'];
        if (body['status'] === 'ACTIVE' || body['status'] === 'INACTIVE') subscription.status = body['status'];
        if (body['updatePendingPayments'] === true) {
          for (const payment of this.payments.values()) {
            if (payment.subscription === subscription.id && payment.status === 'PENDING' && !payment.deleted) {
              payment.value = subscription.value;
            }
          }
        }
        if (subscription.status === 'INACTIVE')
          await this.#emit('SUBSCRIPTION_INACTIVATED', { subscription: { ...subscription } });
        return Response.json(subscription);
      }
      if (method === 'DELETE') {
        subscription.deleted = true;
        for (const payment of this.payments.values()) {
          if (payment.subscription === subscription.id && ['PENDING', 'OVERDUE'].includes(payment.status))
            payment.deleted = true;
        }
        await this.#emit('SUBSCRIPTION_DELETED', { subscription: { ...subscription } });
        return Response.json({ deleted: true, id: subscription.id });
      }
    }
    if (method === 'GET' && (m = /^\/subscriptions\/([\w-]+)\/payments$/.exec(path))) {
      const id = m[1] ?? '';
      if (!this.subscriptions.has(id)) return notFound();
      return list([...this.payments.values()].filter((p) => p.subscription === id && !p.deleted));
    }
    if ((m = /^\/subscriptions\/([\w-]+)\/invoiceSettings$/.exec(path)) && (method === 'POST' || method === 'PUT')) {
      const id = m[1] ?? '';
      if (!this.subscriptions.has(id)) return notFound();
      if (method === 'POST' && this.invoiceSettings.has(id)) return badRequest('configuração já existe');
      this.invoiceSettings.set(id, body);
      return Response.json(body);
    }

    if (method === 'POST' && path === '/payments') {
      for (const field of ['customer', 'billingType', 'value', 'dueDate']) {
        if (body[field] === undefined) return badRequest(`${field} obrigatório`);
      }
      const payment = this.#newPayment({
        customer: String(body['customer']),
        subscription: null,
        value: Number(body['value']),
        dueDate: String(body['dueDate']),
        description: str(body['description']),
        externalReference: typeof body['externalReference'] === 'string' ? body['externalReference'] : null,
      });
      await this.#emit('PAYMENT_CREATED', { payment: { ...payment } });
      return Response.json(payment);
    }
    if (method === 'GET' && path === '/payments') {
      const from = q.get('dueDate[ge]');
      return list(
        [...this.payments.values()].filter(
          (p) =>
            !p.deleted &&
            (!q.get('customer') || p.customer === q.get('customer')) &&
            (!q.get('status') || p.status === q.get('status')) &&
            (!from || p.dueDate >= from),
        ),
      );
    }
    if ((m = /^\/payments\/([\w-]+)$/.exec(path))) {
      const payment = this.payments.get(m[1] ?? '');
      if (!payment) return notFound();
      if (method === 'GET') return Response.json(payment);
      if (method === 'PUT') {
        for (const field of ['billingType', 'value', 'dueDate']) {
          if (body[field] === undefined) return badRequest(`${field} obrigatório`);
        }
        payment.value = Number(body['value']);
        payment.dueDate = String(body['dueDate']);
        if (typeof body['description'] === 'string') payment.description = body['description'];
        await this.#emit('PAYMENT_UPDATED', { payment: { ...payment } });
        return Response.json(payment);
      }
      if (method === 'DELETE') {
        payment.deleted = true;
        await this.#emit('PAYMENT_DELETED', { payment: { ...payment } });
        return Response.json({ deleted: true, id: payment.id });
      }
    }
    if (method === 'GET' && (m = /^\/payments\/([\w-]+)\/pixQrCode$/.exec(path))) {
      if (!this.payments.has(m[1] ?? '')) return notFound();
      return Response.json({
        // PNG de 1×1 transparente: suficiente para a tela de bloqueio nos testes.
        encodedImage: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
        payload: `00020126580014br.gov.bcb.pix0136fake-${m[1] ?? ''}5204000053039865802BR`,
        expirationDate: `${addDays(this.#today(), 365)} 23:59:59`,
      });
    }

    if (method === 'POST' && path === '/invoices') {
      for (const field of [
        'serviceDescription',
        'observations',
        'value',
        'deductions',
        'effectiveDate',
        'municipalServiceName',
        'taxes',
      ]) {
        if (body[field] === undefined) return badRequest(`${field} obrigatório`);
      }
      const paymentId = typeof body['payment'] === 'string' ? body['payment'] : null;
      const invoice = this.#newInvoice(
        paymentId,
        Number(body['value']),
        typeof body['externalReference'] === 'string' ? body['externalReference'] : null,
      );
      await this.#emit('INVOICE_CREATED', { invoice: { ...invoice } });
      return Response.json(invoice);
    }
    if (method === 'GET' && path === '/fiscalInfo/services') {
      const services = [
        { id: '101', description: '1.01 - Análise e desenvolvimento de sistemas', issTax: 2 },
        { id: '103', description: '1.03 - Processamento, armazenamento ou hospedagem de dados', issTax: 2 },
        { id: '105', description: '1.05 - Licenciamento ou cessão de direito de uso de programas', issTax: 2 },
      ];
      const term = (q.get('description') ?? '').toLowerCase();
      return list(services.filter((s) => s.description.toLowerCase().includes(term)));
    }

    if (method === 'POST' && path === '/webhooks') {
      if (this.webhooks.size >= 10) return badRequest('limite de 10 webhooks');
      const webhook: FakeWebhook = {
        id: this.#id('wh'),
        name: str(body['name']),
        url: str(body['url']),
        email: str(body['email']),
        enabled: body['enabled'] !== false,
        interrupted: body['interrupted'] === true,
        authToken: str(body['authToken']),
        events: Array.isArray(body['events']) ? body['events'].map(String) : [],
        penalizedRequestsCount: 0,
      };
      this.webhooks.set(webhook.id, webhook);
      return Response.json(webhook);
    }
    if (method === 'GET' && path === '/webhooks') {
      return list(
        [...this.webhooks.values()].map(({ authToken: _token, ...rest }) => ({ ...rest, hasAuthToken: true })),
      );
    }
    if (method === 'PUT' && (m = /^\/webhooks\/([\w-]+)$/.exec(path))) {
      const webhook = this.webhooks.get(m[1] ?? '');
      if (!webhook) return notFound();
      if (typeof body['interrupted'] === 'boolean') webhook.interrupted = body['interrupted'];
      if (typeof body['url'] === 'string') webhook.url = body['url'];
      if (typeof body['authToken'] === 'string') webhook.authToken = body['authToken'];
      const { authToken: _token, ...rest } = webhook;
      return Response.json({ ...rest, hasAuthToken: true });
    }
    return notFound();
  }

  async #invoicePage(method: string, paymentId: string, pay: boolean): Promise<Response> {
    const payment = this.payments.get(paymentId);
    if (!payment) return new Response('fatura não encontrada', { status: 404 });
    if (pay && method === 'POST') {
      if (payment.status === 'PENDING' || payment.status === 'OVERDUE') await this.pay(paymentId, 'PIX');
      const successUrl = payment.subscription ? this.subscriptions.get(payment.subscription)?.successUrl : null;
      return new Response(null, { status: 303, headers: { location: successUrl ?? `/i/${paymentId}` } });
    }
    const paid = payment.status === 'RECEIVED' || payment.status === 'CONFIRMED';
    const html = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><title>Fatura ${payment.id}</title></head>
<body style="font-family:system-ui;max-width:32rem;margin:3rem auto">
<h1>Fatura simulada</h1>
<p>Asaas de desenvolvimento: nenhum dinheiro de verdade.</p>
<p>${payment.description}</p>
<p>Valor: <strong data-testid="valor">R$ ${payment.value.toFixed(2).replace('.', ',')}</strong> · vence em ${payment.dueDate}</p>
<p>Situação: <strong data-testid="situacao">${paid ? 'Paga' : 'Em aberto'}</strong></p>
${paid ? '' : `<form method="post" action="/i/${payment.id}/pay"><button type="submit">Pagar com PIX (simulado)</button></form>`}
</body></html>`;
    return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } });
  }
}

function list(data: readonly Json[]): Response {
  return Response.json({ object: 'list', hasMore: false, totalCount: data.length, limit: 100, offset: 0, data });
}
