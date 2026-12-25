/**
 * Páginas públicas do silo, renderizadas no servidor (funcionam sem JavaScript):
 * - `POST /public/lists/{id}/subscriptions`: formulário de inscrição (HTML ou JSON com CORS aberto);
 * - `GET /public/lists/{id}/form`: página pronta com o formulário;
 * - `/p/confirmar/{token}`: confirmação do double opt-in (GET mostra o botão, POST confirma);
 * - `/p/preferencias/{token}`: central de preferências;
 * - `/p/descadastro/{token}`: descadastro com clique de confirmação, desfazer, e POST de um clique (RFC 8058).
 * Continuam abertas com a conta suspensa: descadastro nunca pode parar de funcionar.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Services } from '../context.ts';
import { publicSubscribeSchema } from '../lists/public.ts';
import { escapeHtml, page } from './html.ts';

const tokenParams = z.object({ token: z.string().min(10).max(2000) });
const listParams = z.object({ id: z.uuid() });

type FormBody = Record<string, string | string[]>;

/** Corpo `application/x-www-form-urlencoded` (campos repetidos viram lista). */
export function parseForm(text: string): FormBody {
  const out: FormBody = {};
  for (const [key, value] of new URLSearchParams(text)) {
    const current = out[key];
    if (current === undefined) out[key] = value;
    else out[key] = Array.isArray(current) ? [...current, value] : [current, value];
  }
  return out;
}

const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);
/** Campo do formulário preenchido (vazio = ausente). */
const filled = (value: string | string[] | undefined) => {
  const v = first(value);
  return v === undefined || v === '' ? undefined : v;
};
const all = (value: string | string[] | undefined) =>
  value === undefined ? [] : Array.isArray(value) ? value : [value];

function isForm(request: FastifyRequest): boolean {
  return (request.headers['content-type'] ?? '').startsWith('application/x-www-form-urlencoded');
}

function html(reply: FastifyReply, body: string, status = 200): FastifyReply {
  return reply
    .status(status)
    .header('content-type', 'text/html; charset=utf-8')
    .header('cache-control', 'no-store')
    .header('x-robots-tag', 'noindex')
    .header('referrer-policy', 'no-referrer')
    .send(body);
}

export function registerPublicPages(
  app: FastifyInstance,
  services: Services,
  limits: { actions: number; pages: number } = { actions: 10, pages: 60 },
): void {
  const formRateLimit = { config: { rateLimit: { max: limits.actions, timeWindow: '1 minute' } } };
  const pageRateLimit = { config: { rateLimit: { max: limits.pages, timeWindow: '1 minute' } } };
  const { publicLists } = services;
  const badge = async () => (await services.usage.settings())?.features.powered_by_badge ?? true;
  const render = async (title: string, content: string) => {
    const frame = await services.branding.publicFrame();
    return page({ title, content, account: frame.account, brand: frame.brand, badge: await badge() });
  };

  app.addContentTypeParser(
    'application/x-www-form-urlencoded',
    { parseAs: 'string', bodyLimit: 64 * 1024 },
    (_request, body, done) => {
      done(null, parseForm(typeof body === 'string' ? body : body.toString('utf8')));
    },
  );

  // --- Formulário de inscrição ---------------------------------------------------------------

  const cors = (reply: FastifyReply) =>
    reply
      .header('access-control-allow-origin', '*')
      .header('access-control-allow-methods', 'POST, OPTIONS')
      .header('access-control-allow-headers', 'content-type');

  app.options('/public/lists/:id/subscriptions', async (_request, reply) => cors(reply).status(204).send());

  app.post('/public/lists/:id/subscriptions', formRateLimit, async (request, reply) => {
    const { id } = listParams.parse(request.params);
    const form = isForm(request);
    const raw = (request.body ?? {}) as FormBody | Record<string, unknown>;
    const input = publicSubscribeSchema.safeParse(
      form
        ? {
            email: first((raw as FormBody)['email']),
            first_name: filled((raw as FormBody)['first_name']),
            last_name: filled((raw as FormBody)['last_name']),
            captcha_token: filled((raw as FormBody)['cf-turnstile-response']),
            redirect_to: filled((raw as FormBody)['redirect_to']),
          }
        : raw,
    );
    if (!input.success) {
      if (!form) cors(reply);
      if (form)
        return html(
          reply,
          await render('Confira o email', '<p>O endereço de email parece incompleto. Volte e confira.</p>'),
          422,
        );
      throw input.error;
    }
    try {
      const result = await publicLists.subscribe(id, input.data, request.ip);
      if (!form) return await cors(reply).send(result);
      if (input.data.redirect_to) return await reply.redirect(input.data.redirect_to, 303);
      return await html(
        reply,
        await render(
          result.status === 'pending' ? 'Confira sua caixa de entrada' : 'Inscrição feita',
          result.status === 'pending'
            ? '<p>Enviamos um email com o link para confirmar a inscrição. Só depois da confirmação você passa a receber.</p>'
            : '<p>Pronto: você está na lista.</p>',
        ),
      );
    } catch (error) {
      if (!form) {
        cors(reply);
        throw error;
      }
      const detail = error instanceof Error ? error.message : 'Tente de novo em instantes.';
      return await html(reply, await render('Não deu certo', `<p>${escapeHtml(detail)}</p>`), 422);
    }
  });

  /** Página pronta com o formulário (para quem não tem site: é só divulgar o link). */
  app.get('/public/lists/:id/form', pageRateLimit, async (request, reply) => {
    const { id } = listParams.parse(request.params);
    const info = await publicLists.formInfo(id).catch(() => null);
    if (!info)
      return html(
        reply,
        await render('Lista não encontrada', '<p>Este formulário não existe ou foi desativado.</p>'),
        404,
      );
    return html(
      reply,
      await render(
        info.list.name,
        `${info.list.description ? `<p>${escapeHtml(info.list.description)}</p>` : ''}
${subscriptionFormHtml(`${services.publicUrl}/public/lists/${id}/subscriptions`, info.turnstileSiteKey)}`,
      ),
    );
  });

  // --- Confirmação ---------------------------------------------------------------------------

  app.get('/p/confirmar/:token', pageRateLimit, async (request, reply) => {
    const { token } = tokenParams.parse(request.params);
    const info = await publicLists.confirmation(token);
    if (!info)
      return html(
        reply,
        await render(
          'Link expirado',
          '<p>Este link de confirmação não vale mais. Inscreva-se de novo para receber outro.</p>',
        ),
        404,
      );
    return html(
      reply,
      await render(
        'Confirmar inscrição',
        `<p>Confirme a inscrição de <strong>${escapeHtml(info.email)}</strong> na lista <strong>${escapeHtml(info.listName)}</strong>.</p>
<form method="post"><button type="submit">Confirmar inscrição</button></form>`,
      ),
    );
  });

  app.post('/p/confirmar/:token', formRateLimit, async (request, reply) => {
    const { token } = tokenParams.parse(request.params);
    const done = await publicLists.confirm(token, request.ip);
    if (!done) return html(reply, await render('Link expirado', '<p>Este link de confirmação não vale mais.</p>'), 404);
    return await html(
      reply,
      await render(
        'Inscrição confirmada',
        `<p>Obrigado! Você está na lista <strong>${escapeHtml(done.listName)}</strong>.</p>`,
      ),
    );
  });

  // --- Central de preferências ---------------------------------------------------------------

  const preferencesPage = async (token: string, notice?: string) => {
    const prefs = await publicLists.preferences(token);
    const rows = prefs.lists
      .map(
        (
          l,
        ) => `<label class="option"><input type="checkbox" name="list_ids" value="${l.id}"${l.subscribed ? ' checked' : ''}>
<span><strong>${escapeHtml(l.name)}</strong>${l.description ? `<br><small>${escapeHtml(l.description)}</small>` : ''}</span></label>`,
      )
      .join('\n');
    return render(
      'Suas preferências',
      `${notice ? `<p class="notice">${escapeHtml(notice)}</p>` : ''}
<p>Preferências de <strong>${escapeHtml(prefs.email)}</strong>.</p>
<form method="post">
<fieldset><legend>Listas</legend>${rows || '<p>Nenhuma lista disponível.</p>'}</fieldset>
<fieldset><legend>Medição</legend>
<label class="option"><input type="checkbox" name="track_opens" value="1"${prefs.tracking.opens ? ' checked' : ''}><span>Permitir medir a abertura dos emails</span></label>
<label class="option"><input type="checkbox" name="track_clicks" value="1"${prefs.tracking.clicks ? ' checked' : ''}><span>Permitir medir os cliques nos links</span></label>
</fieldset>
<button type="submit">Salvar preferências</button>
</form>
<form method="post" action="/p/descadastro/${escapeHtml(token)}"><input type="hidden" name="confirm" value="1"><button type="submit" class="secondary">Sair de todas as listas</button></form>`,
    );
  };

  app.get('/p/preferencias/:token', pageRateLimit, async (request, reply) => {
    const { token } = tokenParams.parse(request.params);
    try {
      return await html(reply, await preferencesPage(token));
    } catch {
      return await html(reply, await render('Link inválido', '<p>Este link não é válido.</p>'), 404);
    }
  });

  app.post('/p/preferencias/:token', formRateLimit, async (request, reply) => {
    const { token } = tokenParams.parse(request.params);
    const body = (request.body ?? {}) as FormBody;
    try {
      await publicLists.savePreferences(
        token,
        {
          list_ids: all(body['list_ids']).filter((v) => z.uuid().safeParse(v).success),
          track_opens: first(body['track_opens']) === '1',
          track_clicks: first(body['track_clicks']) === '1',
        },
        request.ip,
      );
      return await html(reply, await preferencesPage(token, 'Preferências salvas.'));
    } catch {
      return await html(reply, await render('Link inválido', '<p>Este link não é válido.</p>'), 404);
    }
  });

  // --- Descadastro ---------------------------------------------------------------------------

  app.get('/p/descadastro/:token', pageRateLimit, async (request, reply) => {
    const { token } = tokenParams.parse(request.params);
    const info = await publicLists.unsubscribeInfo(token).catch(() => null);
    if (!info) return html(reply, await render('Link inválido', '<p>Este link não é válido.</p>'), 404);
    const what = info.listName ? `da lista <strong>${escapeHtml(info.listName)}</strong>` : 'de todas as listas';
    return html(
      reply,
      await render(
        'Cancelar inscrição',
        `<p>Deseja tirar <strong>${escapeHtml(info.email)}</strong> ${what}?</p>
<form method="post"><input type="hidden" name="confirm" value="1"><button type="submit">Sim, cancelar inscrição</button></form>
<p><a href="/p/preferencias/${escapeHtml(token)}">Prefiro escolher o que receber</a></p>`,
      ),
    );
  });

  /** Clique de confirmação na página ou POST de um clique (RFC 8058: corpo `List-Unsubscribe=One-Click`). */
  app.post('/p/descadastro/:token', formRateLimit, async (request, reply) => {
    const { token } = tokenParams.parse(request.params);
    const body = (request.body ?? {}) as FormBody;
    const oneClick = first(body['List-Unsubscribe']) === 'One-Click';
    try {
      const result = await publicLists.unsubscribe(token, request.ip, oneClick ? 'one_click' : 'unsubscribe_link');
      if (oneClick)
        return await reply.status(200).header('content-type', 'text/plain; charset=utf-8').send('Inscrição cancelada.');
      const names = result.lists.length
        ? result.lists.map((n) => `<strong>${escapeHtml(n)}</strong>`).join(', ')
        : null;
      return await html(
        reply,
        await render(
          'Inscrição cancelada',
          `<p>${names ? `Você saiu de: ${names}.` : 'Você não receberá mais emails desta lista.'}</p>
<form method="post" action="/p/descadastro/${escapeHtml(token)}/desfazer"><button type="submit" class="secondary">Desfazer</button></form>
<p><a href="/p/preferencias/${escapeHtml(token)}">Ver minhas preferências</a></p>`,
        ),
      );
    } catch {
      if (oneClick) return await reply.status(404).send();
      return await html(reply, await render('Link inválido', '<p>Este link não é válido.</p>'), 404);
    }
  });

  app.post('/p/descadastro/:token/desfazer', formRateLimit, async (request, reply) => {
    const { token } = tokenParams.parse(request.params);
    try {
      const result = await publicLists.undoUnsubscribe(token, request.ip);
      return await html(
        reply,
        await render(
          result.lists.length ? 'Inscrição restaurada' : 'Nada para desfazer',
          result.lists.length
            ? `<p>Você voltou para: ${result.lists.map((n) => `<strong>${escapeHtml(n)}</strong>`).join(', ')}.</p>`
            : '<p>Não há descadastro recente para desfazer.</p>',
        ),
      );
    } catch {
      return await html(reply, await render('Link inválido', '<p>Este link não é válido.</p>'), 404);
    }
  });
}

/** Trecho HTML do formulário (mostrado no console para colar no site do cliente). */
export function subscriptionFormHtml(action: string, turnstileSiteKey: string | null): string {
  return `<form method="post" action="${escapeHtml(action)}">
  <label>Email <input type="email" name="email" required autocomplete="email"></label>
  <label>Nome <input type="text" name="first_name" autocomplete="given-name"></label>
${
  turnstileSiteKey
    ? `  <div class="cf-turnstile" data-sitekey="${escapeHtml(turnstileSiteKey)}"></div>
  <script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>
`
    : ''
}  <button type="submit">Quero receber</button>
</form>`;
}
