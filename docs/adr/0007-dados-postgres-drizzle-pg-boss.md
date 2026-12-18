# ADR-0007 — Dados: PostgreSQL, Drizzle e pg-boss

- **Status:** Aceito (2026-12-18)
- **Data:** 2026-12-18
- **Decisores:** dono da plataforma; Claude (proposta)

## Contexto

Cada silo tem seu Postgres e deve ser leve; não queremos Redis por silo (seção 2). Filas precisam ser
duráveis (campanhas, transacional, webhooks, automações, régua de cobrança).

## Decisão

- **PostgreSQL 18** em dev, CI e produção (a espec. pede 17+). Configuração enxuta nos silos
  (`shared_buffers`, `max_connections` e `work_mem` baixos, definidos por plano).
- **Drizzle ORM + drizzle-kit** para schema e migrations, um diretório de migrations por app
  (`apps/master`, `apps/engine`). Migrations só para frente.
- **pg-boss** para filas e jobs agendados, no próprio Postgres de cada app. Filas com nomes e prioridades
  separados (transacional > marketing). Workers com concorrência configurável.
- **Exatamente-um-efeito:** operações com efeito externo (enviar email, cobrar, entregar webhook) usam
  chave de idempotência gravada com `unique` na mesma transação que muda o estado; o job pode repetir, o
  efeito não.
- **Pool** de conexões pequeno por processo, compatível com o `max_connections` do silo.

## Consequências

- Um silo é só dois containers (engine + Postgres).
- Volume alto de mensagens pesa no Postgres do silo; a retenção por plano (histórico de mensagens) é
  obrigatória e implementada desde a Fase 5.

## Alternativas consideradas

- **BullMQ + Redis:** mais um container por silo.
- **Prisma:** motor de consultas mais pesado e migrations menos transparentes para revisão.
