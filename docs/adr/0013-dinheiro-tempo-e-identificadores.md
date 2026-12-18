# ADR-0013 — Dinheiro, tempo e identificadores

- **Status:** Aceito (2026-12-18)
- **Data:** 2026-12-18
- **Decisores:** dono da plataforma; Claude (proposta)

## Contexto

Pró-rata, excedentes, margens e ciclos de cobrança exigem aritmética exata e uma definição clara de "dia".
Erros de arredondamento ou de fuso geram cobrança errada e problema fiscal.

## Decisão

- **Dinheiro em BRL** é sempre inteiro em **centavos** (`*_cents`, `bigint` no banco, `number` seguro no código,
  com validação de faixa). Nunca `float`. Conversão para o formato do Asaas (decimal) só na borda do cliente HTTP.
- **Custos em US$** (SES) em **micro-dólares** inteiros; a cotação de referência é guardada como inteiro em
  milésimos de real por dólar (ex.: 5,80 → `5800`).
- **Arredondamento:** "meio para cima" no centavo, aplicado **uma única vez** no fim do cálculo
  (`diferença × dias restantes ÷ dias do ciclo` calculado em inteiros e arredondado no último passo).
  Percentuais (desconto, taxas, impostos) em pontos-base (1% = 100).
- **Tempo:** `timestamptz` em UTC no banco; a API usa ISO 8601 UTC. **Ciclos, vencimentos e pró-rata** contam
  dias de calendário em `America/Sao_Paulo`. **Dias restantes = data do próximo vencimento − data da troca**, ambas
  como datas no fuso de São Paulo (o dia da troca conta como dia restante; trocar no último dia do ciclo
  gera 1 dia). Testes com relógio injetado.
- **Identificadores:** UUIDv7 gerados pela aplicação (ordenáveis por tempo, bons para índice). Ids externos
  (Asaas, AWS, Easypanel) ficam em colunas próprias, nunca como chave primária.

## Consequências

- O mesmo cálculo de pró-rata dá o mesmo resultado na simulação e na cobrança.
- Toda função de data recebe um relógio (`Clock`) injetável, o que permite testar bordas (último dia do
  ciclo, troca no mesmo dia, ano bissexto).

## Alternativas consideradas

- **Decimal com biblioteca (decimal.js):** desnecessário para centavos inteiros.
- **Datas sem fuso (UTC puro) para ciclos:** uma troca às 22h em São Paulo cairia no dia seguinte em UTC.
