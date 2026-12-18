# ADR-0003 — Silo por cliente e control plane

- **Status:** Aceito (2026-12-18)
- **Data:** 2026-12-18
- **Decisores:** dono da plataforma; Claude (proposta)

## Contexto

A especificação exige isolamento total por cliente: dados, processo e falhas (seção 1), e um Painel Master
que administra todos os clientes sem acessar seus dados diretamente.

## Decisão

- **Silo:** cada cliente (`Tenant` no master) recebe um engine e um PostgreSQL dedicados, numa rede Docker
  isolada, com chave de criptografia, segredo da API interna, credencial IAM e tenant SES próprios, e o
  subdomínio `<slug>.argosmail.com.br` (mais um domínio próprio opcional).
- **Imagem única versionada** do engine; o master decide a versão de cada silo, o que permite atualizar em
  ondas e fazer rollback.
- **Migrations do engine** rodam no boot do engine (com lock), de modo que atualizar a imagem atualiza o banco
  do silo. Migrations são só para frente e compatíveis com a versão anterior durante uma onda.
- **Control plane:** o master tem banco próprio e fala com cada engine **somente** pela API interna (ADR-0005).
  Dados que o master precisa (uso, saúde) chegam por essa API ou pelo heartbeat.
- **Workspaces** existem dentro do silo, até o limite do plano.
- **Slugs reservados** e o registro global de domínios de envio ficam no master.

## Consequências

- Um bug ou incidente num silo não alcança os dados de outro.
- Custo fixo de memória por cliente (engine + Postgres): a capacidade da VPS é o limite de crescimento e
  precisa ser medida (Fase 10). A alternativa de Postgres compartilhado por servidor, com banco e usuário por
  cliente, fica em aberto (10.2-4) e é possível sem mudar o engine, porque ele só recebe uma `DATABASE_URL`.
- Operações em massa (atualizar todos) são orquestradas pelo master, silo a silo.

## Alternativas consideradas

- **Multi-tenant num único banco com `tenant_id`:** mais barato, mas contraria o requisito de isolamento.
- **Schema por cliente num Postgres compartilhado:** isolamento menor de processo e de falhas.
