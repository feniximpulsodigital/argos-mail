# ADR-0009 — Envio gerenciado pelo Amazon SES

- **Status:** Aceito (2026-12-18)
- **Data:** 2026-12-18
- **Decisores:** dono da plataforma; Claude (proposta)

## Contexto

Decisão do dono: o único provedor de envio é o Amazon SES da plataforma (seções 3.8, 5.6 e 10.1). Cada
cliente envia com o próprio domínio, e um cliente nunca pode enviar como o domínio de outro, nem por bug.

## Decisão

- **Interface `SendingAdapter`** em `packages/email`, com a implementação SES (SES v2 do AWS SDK v3) e um fake
  para dev/testes que entrega no Mailpit. Outros provedores ficam para o backlog, sem refatoração.
- **Recursos AWS por cliente**, criados pelo master no provisionamento e removidos no desprovisionamento:
  configuration set, **tenant SES**, tópico SNS de eventos, usuário/credencial IAM com política restrita às
  identidades e ao configuration set do cliente. Identidades de domínio são associadas ao tenant SES do
  cliente quando ele cadastra o domínio.
- **Três camadas de garantia do remetente:** validação no engine (domínio verificado e do cliente), permissão
  IAM do silo e associação no tenant SES. Todo envio informa o tenant e o configuration set.
- **Registro global de domínios** no master, para recusar domínio já usado por outro cliente.
- **Eventos** chegam por SNS direto no engine, com assinatura da mensagem validada; a assinatura HTTPS é
  criada depois que o engine responde (ajuste de ordem do provisionamento, ver PLANO, risco 1).
- **Filas separadas** transacional × marketing com prioridade; throttling justo pela cota da conta e pela
  taxa por cliente definida no master; circuit breaker; aquecimento de domínio novo.
- **Emails da plataforma** saem de `mail.argosmail.com.br` com configuration set próprio.
- Nomes, limites e cotas de tenants SES, identidades, configuration sets e IAM são **confirmados na
  documentação atual da AWS** na Fase 5 (`docs/integracoes/aws-ses.md`).

## Consequências

- A reputação e a lista de supressão de um cliente não afetam os outros.
- A credencial IAM de um silo comprometido não envia como outro cliente.
- Dependência total de uma conta AWS: a liberação da conta para produção e a cota são pré-requisitos de
  lançamento (10.2-3).

## Alternativas consideradas

- **Um só configuration set/identidade compartilhada:** reputação misturada e sem garantia da AWS.
- **SMTP do SES via nodemailer:** a API v2 dá tenant, configuration set e erros estruturados com menos atrito.
