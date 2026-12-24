/**
 * Leitor de CSV próprio (RFC 4180 + o que planilhas brasileiras exportam): BOM, `;` ou `,` ou tab
 * (detectado pela primeira linha), aspas com `""` dentro, quebras de linha dentro de aspas, CRLF.
 * Gera as linhas uma a uma, para não montar o arquivo inteiro em arrays de uma vez.
 */

export type Delimiter = ',' | ';' | '\t';

/** Escolhe o separador mais frequente fora de aspas na primeira linha. */
export function detectDelimiter(text: string): Delimiter {
  const counts: Record<Delimiter, number> = { ',': 0, ';': 0, '\t': 0 };
  let quoted = false;
  for (const char of text) {
    if (char === '"') quoted = !quoted;
    else if (!quoted && (char === '\n' || char === '\r')) break;
    else if (!quoted && (char === ',' || char === ';' || char === '\t')) counts[char]++;
  }
  if (counts[';'] > counts[','] && counts[';'] >= counts['\t']) return ';';
  if (counts['\t'] > counts[',']) return '\t';
  return ',';
}

export function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** Linhas do CSV (cada uma, a lista de campos). Linhas totalmente vazias são puladas. */
export function* parseCsv(input: string, delimiter: Delimiter = detectDelimiter(stripBom(input))): Generator<string[]> {
  const text = stripBom(input);
  let field = '';
  let row: string[] = [];
  let quoted = false;
  let i = 0;
  const length = text.length;
  const emit = function* (): Generator<string[]> {
    row.push(field);
    field = '';
    if (!(row.length === 1 && row[0] === '')) yield row;
    row = [];
  };
  while (i < length) {
    const char = text.charAt(i);
    if (quoted) {
      if (char === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        quoted = false;
        i++;
        continue;
      }
      field += char;
      i++;
      continue;
    }
    if (char === '"' && field === '') {
      quoted = true;
      i++;
    } else if (char === delimiter) {
      row.push(field);
      field = '';
      i++;
    } else if (char === '\r' || char === '\n') {
      yield* emit();
      i += char === '\r' && text[i + 1] === '\n' ? 2 : 1;
    } else {
      field += char;
      i++;
    }
  }
  if (field !== '' || row.length > 0) yield* emit();
}

/** Cabeçalho + primeiras linhas + total, para a tela de mapeamento. */
export function inspectCsv(input: string, previewRows = 5) {
  const delimiter = detectDelimiter(stripBom(input));
  let header: string[] | null = null;
  const preview: string[][] = [];
  let total = 0;
  for (const row of parseCsv(input, delimiter)) {
    if (!header) {
      header = row.map((cell) => cell.trim());
      continue;
    }
    total++;
    if (preview.length < previewRows) preview.push(row);
  }
  return { delimiter, header: header ?? [], preview, total };
}

const SUGGESTIONS: [RegExp, string][] = [
  [/^(e-?mail|email address|endereço de email|correio)$/i, 'email'],
  [/^(nome|first[ _]?name|primeiro nome|given name)$/i, 'first_name'],
  [/^(sobrenome|last[ _]?name|surname|family name)$/i, 'last_name'],
  [/^(telefone|celular|phone|mobile|whatsapp)$/i, 'phone'],
  [/^(id externo|external[ _]?id|código|codigo|id)$/i, 'external_id'],
  [/^(idioma|language|lang)$/i, 'language'],
  [/^(fuso|timezone|fuso horário|fuso horario)$/i, 'timezone'],
  [/^(cidade|city)$/i, 'address.city'],
  [/^(estado|uf|state)$/i, 'address.state'],
  [/^(cep|postal[ _]?code|zip)$/i, 'address.postal_code'],
  [/^(pa[ií]s|country)$/i, 'address.country'],
];

/** Sugestão de mapeamento pelo nome da coluna (o usuário confirma na tela). */
export function suggestMapping(header: readonly string[], customKeys: readonly string[]): Record<string, string> {
  const mapping: Record<string, string> = {};
  const used = new Set<string>();
  for (const column of header) {
    const name = column.trim();
    const match = SUGGESTIONS.find(([pattern]) => pattern.test(name))?.[1];
    const custom = customKeys.find((key) => key.toLowerCase() === name.toLowerCase().replace(/\s+/g, '_'));
    const target = match ?? (custom ? `custom.${custom}` : null);
    if (target && !used.has(target)) {
      mapping[column] = target;
      used.add(target);
    }
  }
  return mapping;
}
