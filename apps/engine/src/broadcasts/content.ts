/**
 * Conteúdo de campanha por destinatário: parâmetros UTM nos links (também sem rastreamento) e o
 * rodapé de descadastro quando o template não trouxe o link.
 */
import type { BroadcastUtm } from '../db/schema.ts';

const ANCHOR = /<a\b([^>]*?)\bhref\s*=\s*(["'])(.*?)\2([^>]*)>/gis;
const UTM_KEYS = ['source', 'medium', 'campaign', 'content', 'term'] as const;

function decodeEntities(value: string): string {
  return value.replaceAll('&amp;', '&').replaceAll('&quot;', '"').replaceAll('&#39;', "'");
}

function escapeAttribute(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;');
}

export function escapeHtml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

export function hasUtm(utm: BroadcastUtm): boolean {
  return UTM_KEYS.some((key) => Boolean(utm[key]));
}

/**
 * Acrescenta `utm_*` aos links http(s) que ainda não têm o parâmetro. `skip` diz quais links ficam como
 * estão (descadastro, preferências).
 */
export function addUtm(html: string, utm: BroadcastUtm, skip: (url: string) => boolean): string {
  if (!hasUtm(utm)) return html;
  return html.replace(ANCHOR, (whole, before: string, quote: string, href: string, after: string) => {
    const target = decodeEntities(href.trim());
    if (!/^https?:\/\//i.test(target) || skip(target)) return whole;
    let url: URL;
    try {
      url = new URL(target);
    } catch {
      return whole;
    }
    let changed = false;
    for (const key of UTM_KEYS) {
      const value = utm[key];
      if (value && !url.searchParams.has(`utm_${key}`)) {
        url.searchParams.set(`utm_${key}`, value);
        changed = true;
      }
    }
    if (!changed) return whole;
    return `<a${before}href=${quote}${escapeAttribute(url.toString())}${quote}${after}>`;
  });
}

export interface UnsubscribeLinks {
  unsubscribeUrl: string;
  preferencesUrl: string;
}

/** Garante o link de descadastro no corpo (lei e provedores exigem); o template pode trazer o seu. */
export function ensureUnsubscribeFooter(
  rendered: { html: string; text: string },
  links: UnsubscribeLinks,
): { html: string; text: string } {
  const html = rendered.html.includes(links.unsubscribeUrl)
    ? rendered.html
    : (() => {
        const footer = `<div style="text-align:center;font-family:Helvetica,Arial,sans-serif;font-size:12px;line-height:1.5;color:#6b7280;padding:16px">Não quer mais receber estes emails? <a href="${escapeAttribute(links.unsubscribeUrl)}" style="color:#6b7280">Cancelar inscrição</a> · <a href="${escapeAttribute(links.preferencesUrl)}" style="color:#6b7280">Preferências</a></div>`;
        return /<\/body>/i.test(rendered.html)
          ? rendered.html.replace(/<\/body>/i, `${footer}</body>`)
          : `${rendered.html}${footer}`;
      })();
  const text = rendered.text.includes(links.unsubscribeUrl)
    ? rendered.text
    : `${rendered.text}\n\n--\nCancelar inscrição: ${links.unsubscribeUrl}\nPreferências: ${links.preferencesUrl}`;
  return { html, text };
}

/** Cabeçalhos de descadastro em um clique (RFC 2369 + RFC 8058). */
export function unsubscribeHeaders(unsubscribeUrl: string): Record<string, string> {
  return {
    'List-Unsubscribe': `<${unsubscribeUrl}>`,
    'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
  };
}
