import { describe, expect, it } from 'vitest';
import { detectDelimiter, inspectCsv, parseCsv, suggestMapping } from './csv.ts';

const rows = (text: string) => [...parseCsv(text)];

describe('parseCsv', () => {
  it('lê vírgula, aspas, aspas escapadas e quebra de linha dentro de aspas', () => {
    expect(rows('email,nome\r\na@x.com,"Silva, Ana"\nb@x.com,"Diz ""oi""\nnova linha"\n')).toEqual([
      ['email', 'nome'],
      ['a@x.com', 'Silva, Ana'],
      ['b@x.com', 'Diz "oi"\nnova linha'],
    ]);
  });

  it('detecta ponto e vírgula e tab, tira o BOM e pula linhas vazias', () => {
    expect(detectDelimiter('email;nome;cidade\n')).toBe(';');
    expect(detectDelimiter('email\tnome\n')).toBe('\t');
    expect(rows('\uFEFFemail;nome\n\na@x.com;Ana\n\n')).toEqual([
      ['email', 'nome'],
      ['a@x.com', 'Ana'],
    ]);
  });

  it('última linha sem quebra e campos vazios', () => {
    expect(rows('a,,c\n,,')).toEqual([
      ['a', '', 'c'],
      ['', '', ''],
    ]);
  });
});

describe('inspectCsv e suggestMapping', () => {
  it('mostra cabeçalho, prévia, total e sugere o mapeamento', () => {
    const info = inspectCsv('E-mail;Nome;Sobrenome;CEP;Plano\na@x.com;Ana;Silva;01001-000;ouro\nb@x.com;Bia;;;prata\n');
    expect(info.header).toEqual(['E-mail', 'Nome', 'Sobrenome', 'CEP', 'Plano']);
    expect(info.total).toBe(2);
    expect(info.preview[1]).toEqual(['b@x.com', 'Bia', '', '', 'prata']);
    expect(suggestMapping(info.header, ['plano'])).toEqual({
      'E-mail': 'email',
      Nome: 'first_name',
      Sobrenome: 'last_name',
      CEP: 'address.postal_code',
      Plano: 'custom.plano',
    });
  });
});
