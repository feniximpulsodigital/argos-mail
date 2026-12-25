/** Moldura HTML das páginas públicas (leve, sem dependências, legível no celular). */

export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

const STYLE = `
*{box-sizing:border-box}body{margin:0;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;background:#f8fafc;color:#0f172a;line-height:1.5}
main{max-width:34rem;margin:3rem auto;padding:2rem;background:#fff;border:1px solid #e2e8f0;border-radius:12px}
h1{font-size:1.4rem;margin:0 0 1rem}small{color:#64748b}a{color:#4338ca}
button{font:inherit;background:#4f46e5;color:#fff;border:0;border-radius:8px;padding:.65rem 1.1rem;cursor:pointer;margin-top:.75rem}
button.secondary{background:#fff;color:#334155;border:1px solid #cbd5e1}
fieldset{border:1px solid #e2e8f0;border-radius:8px;margin:0 0 1rem;padding:.75rem 1rem}legend{font-weight:600;padding:0 .25rem}
.option{display:flex;gap:.6rem;align-items:flex-start;padding:.35rem 0}.option input{margin-top:.3rem}
label{display:block;margin:.5rem 0}input[type=email],input[type=text]{display:block;width:100%;padding:.55rem;border:1px solid #cbd5e1;border-radius:8px;font:inherit}
.notice{background:#ecfdf5;border:1px solid #a7f3d0;color:#065f46;padding:.5rem .75rem;border-radius:8px}
footer{text-align:center;color:#94a3b8;font-size:.8rem;margin-top:1.5rem}footer p{margin:.25rem 0}`;

/** Marca própria nas páginas públicas: logo (https) e cor dos botões e links (#rrggbb, já validados). */
export interface PageBrand {
  logoUrl: string | null;
  color: string | null;
}

export function page(input: {
  title: string;
  content: string;
  account: string;
  badge: boolean;
  brand?: PageBrand;
}): string {
  const color = input.brand?.color && /^#[0-9a-f]{6}$/i.test(input.brand.color) ? input.brand.color : null;
  const logo = input.brand?.logoUrl?.startsWith('https://')
    ? `<p><img src="${escapeHtml(input.brand.logoUrl)}" alt="${escapeHtml(input.account)}" style="max-height:48px;max-width:200px"></p>`
    : '';
  return `<!doctype html>
<html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${escapeHtml(input.title)} · ${escapeHtml(input.account)}</title>
<style>${STYLE}${color ? `button{background:${color}}a{color:${color}}` : ''}</style></head>
<body><main>${logo}<p><small>${escapeHtml(input.account)}</small></p><h1>${escapeHtml(input.title)}</h1>
${input.content}
<footer>${input.badge ? '<p>Enviado com Argos Mail</p>' : ''}</footer></main></body></html>`;
}
