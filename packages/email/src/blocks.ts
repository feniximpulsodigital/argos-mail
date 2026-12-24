/**
 * Documento de template do Argos Mail: uma árvore de blocos em JSON (formato próprio), editada no
 * console e convertida em MJML → HTML. Os textos podem ter Liquid (`{{ contact.first_name }}`).
 */
import { z } from 'zod';

const id = z.string().min(1).max(40);
const align = z.enum(['left', 'center', 'right']).default('left');
const color = z
  .string()
  .regex(/^#[0-9a-fA-F]{3,8}$/)
  .optional();
/** URL de link/imagem: http(s), mailto ou uma expressão Liquid inteira (`{{ unsubscribe_url }}`). */
const url = z
  .string()
  .trim()
  .max(2000)
  .refine((value) => /^(https?:\/\/|mailto:|\{\{)/i.test(value), 'Use um endereço http(s), mailto: ou uma variável.');

const leafBlock = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('heading'),
    id,
    text: z.string().max(500),
    level: z.int().min(1).max(3).default(1),
    align,
  }),
  /** Texto rico: HTML simples escrito pelo cliente (negrito, itálico, links, listas). */
  z.object({ type: z.literal('text'), id, html: z.string().max(20_000), align }),
  z.object({
    type: z.literal('button'),
    id,
    text: z.string().min(1).max(200),
    url,
    align: align.default('center'),
    background: color,
    color,
  }),
  z.object({
    type: z.literal('image'),
    id,
    src: url,
    alt: z.string().max(300).default(''),
    href: url.optional(),
    width: z.int().min(20).max(1200).optional(),
    align: align.default('center'),
  }),
  z.object({ type: z.literal('divider'), id }),
  z.object({ type: z.literal('spacer'), id, height: z.int().min(4).max(200).default(24) }),
  z.object({ type: z.literal('html'), id, html: z.string().max(50_000) }),
  /** Rodapé com o endereço do remetente e o link de descadastro (obrigatório em marketing). */
  z.object({ type: z.literal('footer'), id, text: z.string().max(2000) }),
]);

export type LeafBlock = z.infer<typeof leafBlock>;

export const blockSchema = z.union([
  leafBlock,
  z.object({
    type: z.literal('columns'),
    id,
    columns: z.array(z.array(leafBlock).max(20)).min(2).max(3),
  }),
]);

export type Block = z.infer<typeof blockSchema>;

export const templateSettingsSchema = z.object({
  background: z
    .string()
    .regex(/^#[0-9a-fA-F]{3,8}$/)
    .default('#f4f4f5'),
  content_background: z
    .string()
    .regex(/^#[0-9a-fA-F]{3,8}$/)
    .default('#ffffff'),
  text_color: z
    .string()
    .regex(/^#[0-9a-fA-F]{3,8}$/)
    .default('#1f2937'),
  link_color: z
    .string()
    .regex(/^#[0-9a-fA-F]{3,8}$/)
    .default('#4f46e5'),
  font_family: z.string().max(200).default('Helvetica, Arial, sans-serif'),
  width: z.int().min(320).max(900).default(600),
});

export const templateDocumentSchema = z.object({
  version: z.literal(1).default(1),
  settings: templateSettingsSchema.default(templateSettingsSchema.parse({})),
  blocks: z.array(blockSchema).max(200),
});

export type TemplateDocument = z.infer<typeof templateDocumentSchema>;

/** Escapa texto para dentro de MJML/HTML (o Liquid continua funcionando: só `{{ }}` e `{% %}` ficam). */
export function escapeText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function escapeAttr(value: string): string {
  return escapeText(value).replace(/"/g, '&quot;');
}

function leafToMjml(block: LeafBlock, doc: TemplateDocument): string {
  const s = doc.settings;
  switch (block.type) {
    case 'heading': {
      const size = { 1: 28, 2: 22, 3: 18 }[block.level] ?? 28;
      return `<mj-text align="${block.align}" font-size="${String(size)}px" font-weight="700" line-height="1.3">${escapeText(block.text)}</mj-text>`;
    }
    case 'text':
      return `<mj-text align="${block.align}" font-size="16px" line-height="1.6">${block.html}</mj-text>`;
    case 'button':
      return `<mj-button align="${block.align}" href="${escapeAttr(block.url)}" background-color="${block.background ?? s.link_color}" color="${block.color ?? '#ffffff'}" font-size="16px" border-radius="6px">${escapeText(block.text)}</mj-button>`;
    case 'image':
      return `<mj-image align="${block.align}" src="${escapeAttr(block.src)}" alt="${escapeAttr(block.alt)}"${block.href ? ` href="${escapeAttr(block.href)}"` : ''}${block.width ? ` width="${String(block.width)}px"` : ''} />`;
    case 'divider':
      return '<mj-divider border-width="1px" border-color="#e5e7eb" />';
    case 'spacer':
      return `<mj-spacer height="${String(block.height)}px" />`;
    case 'html':
      return `<mj-raw>${block.html}</mj-raw>`;
    case 'footer':
      return `<mj-text align="center" font-size="12px" color="#6b7280" line-height="1.5">${escapeText(block.text).replace(/\n/g, '<br />')}</mj-text>`;
  }
}

/** Documento → MJML. Blocos fora de colunas viram uma seção cada (empilham bem no celular). */
export function documentToMjml(doc: TemplateDocument, preheader = ''): string {
  const s = doc.settings;
  const sections = doc.blocks.map((block) => {
    if (block.type === 'columns') {
      const columns = block.columns
        .map((col) => `<mj-column>${col.map((leaf) => leafToMjml(leaf, doc)).join('')}</mj-column>`)
        .join('');
      return `<mj-section background-color="${s.content_background}">${columns}</mj-section>`;
    }
    return `<mj-section background-color="${s.content_background}" padding="0"><mj-column>${leafToMjml(block, doc)}</mj-column></mj-section>`;
  });
  return `<mjml>
  <mj-head>
    <mj-attributes>
      <mj-all font-family="${escapeAttr(s.font_family)}" />
      <mj-text color="${s.text_color}" />
    </mj-attributes>
    <mj-style>a { color: ${s.link_color}; }</mj-style>
    ${preheader ? `<mj-preview>${escapeText(preheader)}</mj-preview>` : ''}
  </mj-head>
  <mj-body background-color="${s.background}" width="${String(s.width)}px">
    ${sections.join('\n    ')}
  </mj-body>
</mjml>`;
}

function htmlToText(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6])>/gi, '\n')
    .replace(/<li[^>]*>/gi, '• ')
    .replace(/<a\s[^>]*href="([^"]*)"[^>]*>(.*?)<\/a>/gi, '$2 ($1)')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function leafToText(block: LeafBlock): string {
  switch (block.type) {
    case 'heading':
      return block.text;
    case 'text':
    case 'html':
      return htmlToText(block.html);
    case 'button':
      return `${block.text}: ${block.url}`;
    case 'image':
      return block.alt ? `[${block.alt}]` : '';
    case 'divider':
      return '----------';
    case 'spacer':
      return '';
    case 'footer':
      return block.text;
  }
}

/** Versão em texto puro gerada dos blocos (o cliente pode substituir por uma própria). */
export function documentToText(doc: TemplateDocument): string {
  return doc.blocks
    .map((block) =>
      block.type === 'columns'
        ? block.columns.map((col) => col.map(leafToText).filter(Boolean).join('\n\n')).join('\n\n')
        : leafToText(block),
    )
    .filter((part) => part !== '')
    .join('\n\n')
    .trim();
}
