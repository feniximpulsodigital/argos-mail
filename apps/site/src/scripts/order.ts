/**
 * Página do pedido: acompanha o estado (pagamento → provisionamento → pronto) e leva ao console
 * quando a conta fica ativa. O token do pedido foi guardado no navegador pelo checkout.
 */
import { api, ApiError, loadOrderToken, type OrderStatus } from '../lib/api.ts';
import { byId, h } from './dom.ts';

const POLL_MS = 3_000;
const REDIRECT_MS = 2_500;

const container = byId('order');
const title = byId('order-title');
const params = new URLSearchParams(location.search);
const orderId = params.get('id') ?? '';
const token = orderId ? loadOrderToken(orderId) : null;

function copyButton(text: string): HTMLButtonElement {
  const button = h('button', { type: 'button', class: 'button secondary small' }, 'Copiar código PIX');
  button.addEventListener('click', () => {
    void navigator.clipboard.writeText(text).then(() => {
      button.textContent = 'Copiado!';
    });
  });
  return button;
}

function paymentView(order: OrderStatus): Node[] {
  const nodes: Node[] = [
    h('p', {}, 'Recebemos seu pedido. Assim que o pagamento for confirmado, criamos sua conta automaticamente.'),
  ];
  if (order.pix_qr_code_png_base64 && order.pix_copy_paste) {
    nodes.push(
      h(
        'div',
        { class: 'card pix' },
        h('strong', {}, 'Pague com PIX e a conta fica pronta em minutos'),
        h('img', {
          src: `data:image/png;base64,${order.pix_qr_code_png_base64}`,
          alt: 'QR Code PIX da fatura',
        }),
        h('textarea', { readonly: true, 'aria-label': 'PIX copia e cola' }, order.pix_copy_paste),
        copyButton(order.pix_copy_paste),
      ),
    );
  }
  if (order.payment_url) {
    nodes.push(
      h('p', {}, h('a', { class: 'button', href: order.payment_url }, 'Abrir a fatura (PIX, boleto ou cartão)')),
    );
  }
  nodes.push(
    h(
      'p',
      { class: 'muted' },
      'Esta página se atualiza sozinha. Pagou com boleto? A confirmação pode levar até 3 dias úteis; avisamos por email.',
    ),
  );
  return nodes;
}

function progressView(order: OrderStatus): Node[] {
  const { done, total, failed } = order.progress;
  if (failed) {
    return [
      h(
        'p',
        { class: 'notice' },
        'A criação da sua conta está demorando mais que o normal. Nossa equipe já foi avisada e vai concluir manualmente; você recebe o acesso por email.',
      ),
    ];
  }
  const percent = total > 0 ? Math.max(5, Math.round((done / total) * 100)) : 5;
  const bar = h('div', {
    class: 'progress',
    role: 'progressbar',
    'aria-valuemin': '0',
    'aria-valuemax': '100',
    'aria-valuenow': String(percent),
    'aria-label': 'Progresso da criação da conta',
  });
  bar.append(h('span', { style: `width: ${String(percent)}%` }));
  return [
    h('p', {}, 'Pagamento confirmado! Estamos criando o seu ambiente dedicado. Isso leva poucos minutos.'),
    bar,
    h('p', { class: 'muted' }, total > 0 ? `${String(done)} de ${String(total)} etapas concluídas.` : 'Começando…'),
  ];
}

function render(order: OrderStatus): boolean {
  switch (order.status) {
    case 'pending_payment':
      title.textContent = 'Falta só o pagamento';
      container.replaceChildren(...paymentView(order));
      return true;
    case 'provisioning':
      title.textContent = 'Estamos preparando sua conta';
      container.replaceChildren(...progressView(order));
      return true;
    case 'active': {
      title.textContent = 'Sua conta está pronta!';
      const nodes: Node[] = [
        h('p', {}, `Enviamos o link de acesso para o email do responsável. Seu endereço: ${order.slug}.`),
      ];
      if (order.console_url) {
        nodes.push(h('p', {}, h('a', { class: 'button', href: order.console_url }, 'Entrar no console')));
        setTimeout(() => {
          if (order.console_url) location.assign(order.console_url);
        }, REDIRECT_MS);
      }
      container.replaceChildren(...nodes);
      return false;
    }
    default:
      title.textContent = 'Pedido encerrado';
      container.replaceChildren(
        h(
          'p',
          { class: 'notice' },
          'Este pedido não está mais ativo. Se você pagou, fale com a gente pelo email de contato.',
        ),
      );
      return false;
  }
}

async function poll(): Promise<void> {
  if (!orderId || !token) {
    title.textContent = 'Pedido não encontrado neste navegador';
    container.replaceChildren(
      h(
        'p',
        { class: 'notice' },
        'Abra esta página no mesmo navegador em que fez o pedido. Se já pagou, fique tranquilo: a confirmação e o acesso à conta chegam por email.',
      ),
    );
    return;
  }
  let keepPolling = true;
  try {
    keepPolling = render(await api.order(orderId, token));
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) {
      title.textContent = 'Pedido não encontrado';
      container.replaceChildren(
        h('p', { class: 'notice' }, 'Não encontramos este pedido. Confira o link ou fale com a gente.'),
      );
      return;
    }
    // Falha de rede passageira: tenta de novo no próximo ciclo sem apagar o que já está na tela.
  }
  if (keepPolling) setTimeout(() => void poll(), POLL_MS);
}

void poll();
