# ADR-0005 — API interna master ↔ engine com HMAC

- **Status:** Aceito (2026-12-18)
- **Data:** 2026-12-18
- **Decisores:** dono da plataforma; Claude (proposta)

## Contexto

O master precisa consultar saúde e uso, aplicar limites, suspender, gerar sessões de suporte e publicar
comunicados em cada silo; o engine envia heartbeat e uso diário ao master (seção 6). A especificação pede
HMAC com timestamp anti-replay e que `/internal/*` nunca seja exposto publicamente.

## Decisão

- **Contrato** em `packages/shared`: schemas Zod de cada endpoint, usados pelos dois lados. Mudanças no
  contrato são versionadas (`X-Argos-Internal-Version`) e compatíveis durante as ondas de atualização.
- **Assinatura:** `HMAC-SHA256(secret, método + "\n" + caminho com query + "\n" + timestamp + "\n" + nonce + "\n" + SHA-256(corpo))`,
  enviada em cabeçalhos próprios com timestamp (Unix ms) e nonce aleatório. O receptor:
  rejeita timestamp fora de ±5 min; compara em tempo constante; guarda o nonce pelo tempo da janela e
  rejeita repetição.
- **Segredo por silo**, gerado no provisionamento, guardado criptografado no master e passado ao engine por
  variável de ambiente. Rotação: o engine aceita dois segredos (atual e anterior) durante a troca.
- **Exposição:** o engine escuta `/internal/*` numa **porta separada** que só existe na rede interna; o
  Traefik público nunca roteia para ela. Engine → master usa a URL interna do master quando estão no mesmo
  servidor, e a pública com HMAC quando não.
- **Idempotência:** o uso diário é identificado por (tenant, data); reenvio substitui.
- **Níveis de suspensão:** `billing` (tela de bloqueio, envios pausados, API 402), aplicado pelo engine; a
  parada do engine após N dias é feita pelo master via `Orchestrator`, não pela API interna.

## Consequências

- Um token vazado de um silo não serve para outro silo.
- O nonce exige um pequeno armazenamento com expiração (tabela no Postgres do lado receptor).

## Alternativas consideradas

- **mTLS:** forte, mas exige uma PKI própria e rotação de certificados por silo; HMAC atende com menos
  operação. Pode ser somado depois.
- **JWT com chave compartilhada:** não cobre a integridade do corpo nem o replay sem trabalho extra.
