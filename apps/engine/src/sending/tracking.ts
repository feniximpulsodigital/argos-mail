/**
 * Rastreamento (seção 5.9): pixel de abertura e redirecionamento assinado de clique. Links da central
 * de preferências, de descadastro e da versão web nunca passam pelo rastreamento; um link também
 * pode ficar de fora com o atributo `data-argos-notrack`.
 */
import type { Clock } from '@argos/shared/dates';
import { eq } from 'drizzle-orm';
import { addContactEvent } from '../contacts/service.ts';
import type { Database } from '../db/client.ts';
import { messagePayloads, messages } from '../db/schema.ts';
import { addMessageEvent } from '../messages/service.ts';
import type { Signals } from '../automations/signals.ts';
import type { SiloKeys } from '../security/keys.ts';

/** GIF transparente 1x1 válido. */
export const TRANSPARENT_GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

export interface TrackingOptions {
  messageId: string;
  baseUrl: string;
  opens: boolean;
  clicks: boolean;
  /** URLs que não podem ser rastreadas (descadastro, preferências, versão web). */
  untracked?: readonly string[];
}

const ANCHOR = /<a\b([^>]*?)\bhref\s*=\s*(["'])(.*?)\2([^>]*)>/gis;

function decodeEntities(value: string): string {
  return value.replaceAll('&amp;', '&').replaceAll('&quot;', '"').replaceAll('&#39;', "'");
}

export function trackingToken(keys: SiloKeys, messageId: string, kind: 'o' | 'c', link?: number): string {
  return keys.signLink({ m: messageId, k: kind, ...(link !== undefined ? { l: String(link) } : {}) });
}

export function readTrackingToken(
  keys: SiloKeys,
  token: string,
): { messageId: string; kind: 'o' | 'c'; link: number | null } | null {
  const payload = keys.verifyLink(token);
  if (!payload?.['m'] || (payload['k'] !== 'o' && payload['k'] !== 'c')) return null;
  const link = payload['l'] === undefined ? null : Number.parseInt(payload['l'], 10);
  if (link !== null && (!Number.isInteger(link) || link < 0)) return null;
  return { messageId: payload['m'], kind: payload['k'], link };
}

/** Reescreve os links e acrescenta o pixel. Devolve o HTML e a lista dos links originais. */
export function applyTracking(
  keys: SiloKeys,
  html: string,
  options: TrackingOptions,
): { html: string; links: string[] } {
  const links: string[] = [];
  const base = options.baseUrl.replace(/\/+$/, '');
  const untracked = new Set(options.untracked ?? []);
  let out = html;
  if (options.clicks) {
    out = out.replace(ANCHOR, (whole, before: string, quote: string, href: string, after: string) => {
      const target = decodeEntities(href.trim());
      const attributes = `${before} ${after}`;
      if (
        !/^https?:\/\//i.test(target) ||
        /\bdata-argos-notrack\b/i.test(attributes) ||
        untracked.has(target) ||
        target.startsWith(`${base}/p/`)
      ) {
        return whole;
      }
      const index = links.push(target) - 1;
      const url = `${base}/t/c/${trackingToken(keys, options.messageId, 'c', index)}`;
      return `<a${before}href=${quote}${url}${quote}${after}>`;
    });
  }
  if (options.opens) {
    const pixel = `<img src="${base}/t/o/${trackingToken(keys, options.messageId, 'o')}" width="1" height="1" alt="" style="display:block;width:1px;height:1px;border:0" />`;
    out = /<\/body>/i.test(out) ? out.replace(/<\/body>/i, `${pixel}</body>`) : `${out}${pixel}`;
  }
  return { html: out, links };
}

/** Consentimento: campo do contato quando informado; senão, a regra do workspace. */
export function shouldTrack(contactConsent: boolean | null | undefined, workspaceDefault: boolean): boolean {
  return contactConsent ?? workspaceDefault;
}

// ---------------------------------------------------------------------------------------------
// Registro de aberturas e cliques

export class TrackingService {
  readonly #db: Database;
  readonly #clock: Clock;
  readonly #keys: SiloKeys;

  readonly #signals: Signals;

  constructor(db: Database, clock: Clock, keys: SiloKeys, signals: Signals) {
    this.#db = db;
    this.#clock = clock;
    this.#keys = keys;
    this.#signals = signals;
  }

  async #message(token: string, kind: 'o' | 'c') {
    const parsed = readTrackingToken(this.#keys, token);
    if (parsed?.kind !== kind) return null;
    const message = await this.#db.query.messages.findFirst({ where: eq(messages.id, parsed.messageId) });
    return message ? { message, link: parsed.link } : null;
  }

  async recordOpen(token: string, userAgent: string | null): Promise<void> {
    const found = await this.#message(token, 'o');
    if (!found) return;
    const { message } = found;
    const now = this.#clock.now();
    await addMessageEvent(this.#db, message, 'open', { user_agent: userAgent?.slice(0, 300) ?? null }, now);
    if (!message.openedAt) {
      await this.#db.update(messages).set({ openedAt: now }).where(eq(messages.id, message.id));
      if (message.contactId) {
        await addContactEvent(this.#db, message.workspaceId, message.contactId, 'message.opened', {
          message_id: message.id,
          subject: message.subject,
        });
        await this.#signals.emailActivity(this.#db, message.workspaceId, message.contactId, {
          action: 'opened',
          messageId: message.id,
          broadcastId: message.broadcastId,
        });
      }
    }
  }

  /** Devolve a URL original (ou nulo se o link não vale). */
  async recordClick(token: string, userAgent: string | null): Promise<string | null> {
    const found = await this.#message(token, 'c');
    if (found?.link === null || !found) return null;
    const { message, link } = found;
    const payload = await this.#db.query.messagePayloads.findFirst({
      where: eq(messagePayloads.messageId, message.id),
      columns: { links: true },
    });
    const url = payload?.links[link];
    if (!url) return null;
    const now = this.#clock.now();
    await addMessageEvent(this.#db, message, 'click', { url, user_agent: userAgent?.slice(0, 300) ?? null }, now);
    if (!message.clickedAt) {
      // Clique sem abertura registrada (imagens bloqueadas): conta como aberto também.
      await this.#db
        .update(messages)
        .set({ clickedAt: now, ...(message.openedAt ? {} : { openedAt: now }) })
        .where(eq(messages.id, message.id));
      if (message.contactId) {
        await addContactEvent(this.#db, message.workspaceId, message.contactId, 'message.clicked', {
          message_id: message.id,
          url,
        });
        await this.#signals.emailActivity(this.#db, message.workspaceId, message.contactId, {
          action: 'clicked',
          messageId: message.id,
          broadcastId: message.broadcastId,
          url,
        });
      }
    }
    return url;
  }
}
