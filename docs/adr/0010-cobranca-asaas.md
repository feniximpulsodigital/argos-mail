# ADR-0010 — Cobrança com Asaas

- **Status:** Aceito (2026-12-18)
- **Data:** 2026-12-18
- **Decisores:** dono da plataforma; Claude (proposta)

## Contexto

A cobrança usa o Asaas (seção 4): clientes, assinaturas, cobranças avulsas, NFS-e e webhooks. Regras do
dono: venceu, suspende até pagar; pagou, reativa na hora; pró-rata em upgrade e downgrade; cortesia sem
cobrança; checkout sem dados de cartão no nosso site.

## Decisão

- **Só o master** fala com o Asaas; o engine recebe o estado de cobrança pela API interna.
- **Cliente HTTP próprio e fino** para o Asaas (sem SDK de terceiros), com base URL por ambiente, cabeçalhos
  `access_token` e `User-Agent`, timeouts, retentativa só em erros transitórios, e chave criptografada.
  Em dev e CI, **sempre sandbox**; o código recusa iniciar em dev com chave de produção (`$aact_prod_`).
- **Espelho local:** o master guarda cliente, assinatura e cobranças do Asaas com os ids externos; o
  `externalReference` é o id do tenant.
- **Webhooks:** persistidos pelo `id` do evento com `unique`, resposta 200 imediata, processamento em fila
  (pg-boss), monitor de fila pausada e **reconciliação diária** que corrige divergências consultando a API.
- **Máquina de estados do tenant** é a única fonte de verdade sobre ativo/suspenso; eventos do Asaas e ações
  manuais do dono são entradas dela.
- **Pró-rata** é uma função pura em `packages/shared` (`diferença × dias restantes ÷ dias do ciclo`, em
  centavos, arredondamento definido no ADR-0013), usada pela simulação e pela aplicação.
- **Checkout** sem cartão: assinatura com `billingType: UNDEFINED` e redirecionamento para a página de
  pagamento do Asaas.
- Endpoints, campos e o mecanismo de crédito do downgrade são **confirmados na documentação atual** na
  Fase 3 (`docs/integracoes/asaas.md`).

## Consequências

- Nenhum dado de cartão passa pelo Argos Mail (sem escopo PCI).
- O Asaas pode pausar a fila de webhooks após falhas; a reconciliação diária garante que nada se perca.

## Alternativas consideradas

- **Outro gateway (Stripe, Pagar.me):** decisão do dono pelo Asaas (PIX, boleto e NFS-e integrada).
- **SDK não oficial do Asaas:** risco de licença e manutenção; o cliente próprio é pequeno.
