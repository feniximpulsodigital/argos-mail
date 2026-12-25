/**
 * Renderização: documento de blocos (ou MJML escrito à mão) → HTML com Liquid → mensagem por
 * destinatário. Liquid escapa HTML por padrão no corpo; filtro desconhecido ou sintaxe inválida é
 * erro que bloqueia o envio e aparece na prévia.
 */
import { createRequire } from 'node:module';
import { Liquid, LiquidError } from 'liquidjs';
import { documentToMjml, documentToText, type TemplateDocument } from './blocks.ts';

/** Tipos mínimos do mjml 5 (o pacote não publica tipos): só o que o Argos Mail usa. */
interface MjmlError {
  line: number;
  message: string;
}
type Mjml2Html = (
  input: string,
  options?: { validationLevel?: 'strict' | 'soft' | 'skip'; keepComments?: boolean; ignoreIncludes?: boolean },
) => Promise<{ html: string; errors: MjmlError[] }>;
// Carregado por require: sem tipos publicados, o import ESM exigiria uma declaração global de módulo.
const mjml2html = createRequire(import.meta.url)('mjml') as Mjml2Html;

export interface TemplateIssue {
  /** Onde: assunto, preheader, corpo HTML, texto ou MJML. */
  part: 'subject' | 'preheader' | 'html' | 'text' | 'mjml';
  message: string;
  line?: number;
}

export class TemplateError extends Error {
  override readonly name = 'TemplateError';
  readonly issues: readonly TemplateIssue[];

  constructor(issues: readonly TemplateIssue[]) {
    super(issues.map((i) => `${i.part}${i.line ? ` (linha ${String(i.line)})` : ''}: ${i.message}`).join('; '));
    this.issues = issues;
  }
}

export interface TemplateSource {
  subject: string;
  preheader?: string;
  /** Um dos dois: documento de blocos (editor visual) ou MJML (modo avançado). */
  document?: TemplateDocument;
  mjml?: string;
  /** Texto puro próprio; vazio = gerado dos blocos (ou do HTML). */
  text?: string | null;
}

/** HTML ainda com as tags Liquid, pronto para renderizar por destinatário. */
export interface CompiledTemplate {
  subject: string;
  preheader: string;
  html: string;
  text: string;
}

export interface RenderedMessage {
  subject: string;
  html: string;
  text: string;
}

const LIMITS = { parseLimit: 1_000_000, renderLimit: 2_000, memoryLimit: 20_000_000 };

const htmlEngine = new Liquid({ outputEscape: 'escape', strictFilters: true, ownPropertyOnly: true, ...LIMITS });
const plainEngine = new Liquid({ strictFilters: true, ownPropertyOnly: true, ...LIMITS });

function liquidIssue(part: TemplateIssue['part'], error: unknown): TemplateIssue {
  if (error instanceof LiquidError) {
    const line = error.token.getPosition()[0];
    return { part, message: error.message.split(', line:')[0] ?? error.message, ...(line ? { line } : {}) };
  }
  return { part, message: error instanceof Error ? error.message : 'erro desconhecido' };
}

function check(engine: Liquid, part: TemplateIssue['part'], source: string, issues: TemplateIssue[]): void {
  try {
    engine.parse(source);
  } catch (error) {
    issues.push(liquidIssue(part, error));
  }
}

function htmlToPlain(html: string): string {
  return html
    .replace(/<(style|head|script)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n\s*\n+/g, '\n\n')
    .trim();
}

/** Compila o template (MJML → HTML) e confere o Liquid de todas as partes. Lança `TemplateError`. */
export async function compileTemplate(source: TemplateSource): Promise<CompiledTemplate> {
  const issues: TemplateIssue[] = [];
  const preheader = source.preheader ?? '';
  const mjmlSource = source.mjml ?? (source.document ? documentToMjml(source.document, preheader) : null);
  if (mjmlSource === null) throw new TemplateError([{ part: 'mjml', message: 'Template sem conteúdo.' }]);

  check(plainEngine, 'subject', source.subject, issues);
  check(plainEngine, 'preheader', preheader, issues);
  check(htmlEngine, 'mjml', mjmlSource, issues);
  const customText = source.text?.trim() ? source.text : null;
  if (customText) check(plainEngine, 'text', customText, issues);
  if (issues.length > 0) throw new TemplateError(issues);

  const result = await mjml2html(mjmlSource, { validationLevel: 'soft', keepComments: false, ignoreIncludes: true });
  const fatal = result.errors.filter((e) => /unknown|not allowed|invalid/i.test(e.message));
  if (fatal.length > 0) {
    throw new TemplateError(fatal.map((e) => ({ part: 'mjml', message: e.message, line: e.line })));
  }
  const text = customText ?? (source.document ? documentToText(source.document) : htmlToPlain(result.html));
  return { subject: source.subject, preheader, html: result.html, text };
}

/** Template já interpretado: renderiza muitos destinatários sem reler o Liquid (campanhas). */
export interface PreparedTemplate {
  render(variables: Record<string, unknown>): Promise<RenderedMessage>;
}

/** Interpreta o Liquid das três partes uma vez. Lança `TemplateError` se alguma não compila. */
export function prepareTemplate(compiled: CompiledTemplate): PreparedTemplate {
  const issues: TemplateIssue[] = [];
  const parse = (engine: Liquid, part: TemplateIssue['part'], source: string) => {
    try {
      return engine.parse(source);
    } catch (error) {
      issues.push(liquidIssue(part, error));
      return [];
    }
  };
  const subject = parse(plainEngine, 'subject', compiled.subject);
  const html = parse(htmlEngine, 'html', compiled.html);
  const text = parse(plainEngine, 'text', compiled.text);
  if (issues.length > 0) throw new TemplateError(issues);
  return {
    async render(variables) {
      const errors: TemplateIssue[] = [];
      const run = async (engine: Liquid, part: TemplateIssue['part'], template: typeof subject) => {
        try {
          return (await engine.render(template, variables)) as string;
        } catch (error) {
          errors.push(liquidIssue(part, error));
          return '';
        }
      };
      const [s, h, t] = await Promise.all([
        run(plainEngine, 'subject', subject),
        run(htmlEngine, 'html', html),
        run(plainEngine, 'text', text),
      ]);
      if (errors.length > 0) throw new TemplateError(errors);
      return { subject: s.replace(/[\r\n]+/g, ' ').trim(), html: h, text: t };
    },
  };
}

/** Renderiza para um destinatário. Variáveis são dado: o HTML delas sai escapado no corpo. */
export async function renderMessage(
  compiled: CompiledTemplate,
  variables: Record<string, unknown>,
): Promise<RenderedMessage> {
  return prepareTemplate(compiled).render(variables);
}
