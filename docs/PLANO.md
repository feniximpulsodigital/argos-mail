# Argos Mail — Plano de execução

Status: **aprovado pelo dono em 2026-12-18** · Data: 2026-12-18
Referências: [especificação](../PROMPT-ARGOS-MAIL.md) · [CLAUDE.md](../CLAUDE.md) · [ADRs](adr/README.md)

## Como ler este plano

- O trabalho segue as fases da seção 9 da especificação. **Cada fase termina com uma parada:** mostro o que
  foi feito, como testar e a saída real de `pnpm verify`, e só sigo com o OK do dono.
- Cada fase tem **tarefas** (viram commits pequenos) e **critérios de aceite** (o que precisa ser
  demonstrável). Um critério só conta com a saída real do comando ou o roteiro manual executado.
- **"Definição de pronto" vale para toda tarefa:** typecheck, lint, testes (unitários + integração do que
  foi tocado) e build verdes; licenças verificadas; nenhum segredo no diff; ADR novo ou atualizado se
  houve decisão de arquitetura.
- Antes de cada integração externa (Asaas, Easypanel, AWS, MCP, Claude, OpenAI, Gemini, Cloudflare) há uma
  tarefa explícita **"conferir documentação atual"**, cujo resultado vai para `docs/integracoes/<nome>.md`
  (endpoints, campos e limites confirmados, com data e link). O código só é escrito depois.

---

## Perguntas pendentes

### Respondidas em 2026-12-18 (afetavam a Fase 1)

| #   | Pergunta              | Decisão do dono                                                                                                                                                                                                                                            |
| --- | --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P1  | Allowlist de licenças | Ampliada com **BlueOak-1.0.0, CC0-1.0, Python-2.0 e CC-BY-4.0**; **MPL-2.0 só em ferramenta de build**, com exceção nominal por pacote ([ADR-0008](adr/0008-politica-de-licencas.md)).                                                                     |
| P2  | S3 local de dev       | **SeaweedFS** (Apache-2.0) no lugar do MinIO.                                                                                                                                                                                                              |
| P3  | Código e CI           | **GitHub + GitHub Actions + GHCR.** Repositório `feniximpulsodigital/argos-mail`, criado pelo dono em 2026-12-18.                                                                                                                                          |
| P4  | Versão do Node        | Aprovado "Node 24", mas a recomendação partiu de um erro meu: em dezembro/2026 a LTS ativa é o **Node 26** (o 24 está em manutenção). Fixado em **Node 26**, conforme a espec. ("Node.js LTS"). O dono autorizou instalar o Node 26 no host em 2026-12-18. |

### Para responder quando a fase chegar (já previstas na seção 10.2 da espec. ou encontradas na leitura)

| Fase | Pergunta                                                                                                                                                                                                                                                                     |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 3    | Preços finais dos planos (10.2-2) e dados fiscais da NFS-e: código de serviço municipal, alíquota de ISS e regime tributário (10.2-5).                                                                                                                                       |
| 3    | **Dias de teste × "provisiona no primeiro pagamento".** Um plano com teste grátis (`trial_days > 0`) provisiona antes de pagar? Proposta: sim, o tenant nasce `provisioning` com a primeira cobrança vencendo ao fim do teste; sem pagamento, suspende como qualquer atraso. |
| 3    | **Crédito de downgrade.** O Asaas não tem um "saldo de crédito" nativo conhecido por mim; a ideia é abater o valor da próxima cobrança gerada da assinatura. Confirmo o mecanismo na documentação e trago a proposta antes de implementar.                                   |
| 3    | Cortesia que vence: a escolha padrão ao criar é "virar padrão (gera assinatura)" ou "suspender"?                                                                                                                                                                             |
| 5    | Região do SES (10.2-3; preferência `sa-east-1`) e liberação da conta para produção.                                                                                                                                                                                          |
| 8    | Modelo sugerido e provedores no lançamento (10.2-1).                                                                                                                                                                                                                         |
| 10   | Plano pago do Easypanel, bucket S3 de backup, DNS na Cloudflare, migração para VPS dedicada, Postgres compartilhado por servidor (10.2-4). Meta do teste de carga.                                                                                                           |

---

## Riscos e pontos de atenção identificados na leitura

1. **Ordem do provisionamento × SNS.** A assinatura HTTPS do tópico SNS precisa ser confirmada pelo engine,
   que só existe depois do passo 4. Ajuste proposto: o passo 3 cria configuration set, tenant SES, tópico e
   IAM; a **assinatura SNS** é criada depois do `/internal/health` responder (novo passo 5b), e o engine
   confirma a assinatura sozinho validando a mensagem SNS.
2. **Capacidade da VPS atual.** Estimativa a confirmar na Fase 10: engine ~200–300 MB + Postgres enxuto
   ~80–150 MB por silo ocioso. Com ~7,5 GB livres e o bloqueio em 80%, a VPS atual comporta **na ordem de
   10 a 15 silos** antes de pedir outro servidor ou o Postgres compartilhado (10.2-4). Por isso o engine
   roda API e workers **no mesmo processo** por padrão (`ENGINE_ROLE=all`), com opção de separar.
3. **Recursos nativos que precisam ser confirmados** antes da fase correspondente: backup de banco do
   Easypanel configurável pela API (Fase 2), tenants do SES e associação a identidades/configuration sets
   (Fase 5), certificado curinga via Cloudflare no Traefik do Easypanel (Fase 10), alteração de cobranças
   pendentes ao fazer `PUT /subscriptions/{id}` no Asaas (Fase 3). Se algum não existir como descrito,
   paro e trago alternativas.
4. **Imagens otimizadas no site Astro.** O serviço de imagem padrão do Astro usa `sharp`, que embute
   `libvips` (LGPL-3.0, proibida). O site usa o serviço de imagem "passthrough" ou imagens já otimizadas
   no build, sem `sharp`.
5. **Transacional suspenso por atraso** pode quebrar o sistema do cliente (recuperação de senha). Os emails
   de vencimento avisam isso em destaque, como pede a espec.; o dono tem "prazo extra" por cliente.

---

## Fase 1 — Fundação

**Objetivo:** repositório pronto para receber código com qualidade garantida desde o primeiro commit.

Tarefas:

1. `git init`, `.gitignore`, `.gitattributes` (LF), `.editorconfig`, `.nvmrc`, `LICENSE` proprietária
   ("todos os direitos reservados").
2. Monorepo: `pnpm-workspace.yaml`, `turbo.json`, `packageManager` fixado, scripts raiz da tabela do CLAUDE.md.
3. `packages/config`: tsconfig base estrito, ESLint (flat config + typescript-eslint `strictTypeChecked`,
   incluindo `no-floating-promises`), Prettier.
4. Esqueletos compiláveis de `apps/master`, `apps/engine`, `apps/site`, `packages/shared`, `packages/email`,
   `packages/ui`, cada um com um teste mínimo, `/health` nos servidores.
5. **Verificação de licenças:** script `pnpm check:licenses` (relatório do `pnpm licenses` + política própria) com a allowlist do
   ADR-0008; inclui teste que prova que ele **falha** com um pacote de licença proibida (fixture).
6. `infra/dev/compose.yml`: Postgres do master, Postgres de um silo de exemplo, Mailpit, Traefik, S3 local
   (conforme P2). `.env.example` completo e comentado.
7. Testcontainers configurado com um teste de integração que sobe Postgres real e roda uma migration.
8. `packages/shared`: **contrato da API interna** (schemas Zod de request/response de cada `/internal/*`,
   heartbeat e uso diário), implementação de assinatura e verificação HMAC com janela anti-replay de 5 min,
   utilitários de dinheiro (centavos) e datas (`America/Sao_Paulo`). Testes unitários de HMAC: assinatura
   válida, corpo adulterado, timestamp fora da janela, replay do mesmo nonce.
9. CI (GitHub Actions): install com cache → typecheck → lint → testes → integração → build → licenças.
   Job de publicação de imagens no GHCR com tag de versão, **desligado** até a Fase 10.
10. Dockerfiles multi-stage de master e engine (usuário não-root, imagem final só com produção).

Critérios de aceite:

- [x] `pnpm install && pnpm verify` passa do zero num clone limpo (saída anexada).
- [x] `pnpm check:licenses` passa no repositório e **falha** no teste com fixture proibida.
- [x] `pnpm dev:infra` sobe todos os serviços; Mailpit acessível em `localhost:8025`.
- [x] `docker build` de master e engine conclui; `GET /health` responde 200 nos containers.
- [x] Testes de HMAC e do contrato da API interna verdes.
- [x] CI verde no primeiro push ([execução](https://github.com/feniximpulsodigital/argos-mail/actions/runs/50386290724)).

### Resultado da Fase 1 (2026-12-18)

- **Verificação:** `pnpm verify` verde num clone limpo, em `node:26` (83 testes unitários, 4 de integração com
  PostgreSQL 18 real, 533 dependências de terceiros dentro da política de licenças).
- **Imagens:** engine e master sobem com `healthy`. O engine aplica as migrations no boot, responde `/health`, serve a
  SPA e atende `/internal/health` assinado na porta interna, que não é publicada; replay e requisição sem assinatura
  dão 401.
- **Diferenças em relação às tarefas acima:**
  - os helpers HTTP comuns viraram o pacote `packages/server-kit`;
  - o verificador de licenças é próprio (`tools/license-check`), lendo o relatório do pnpm;
  - o S3 de dev é o SeaweedFS (P2);
  - a toolbox `node:26` (`scripts/toolbox.sh`) supre a falta do Node 26 no host;
  - o `sharp` é removido por override do pnpm.
- **Pendências:** `pnpm e2e` (entrou na Fase 2).

## Fase 2 — Master: núcleo

Tarefas:

1. Banco do master (Drizzle): usuários, papéis (`owner`, `financeiro`, `suporte`), sessões, audit log,
   planos, **versões de preço**, tenants, histórico de estado, modos de cobrança, servidores, eventos de
   provisionamento.
2. **Auth:** email + senha (argon2id), **2FA TOTP obrigatório** com códigos de recuperação, sessões revogáveis,
   rate limit, CSRF.
3. **Planos:** CRUD completo (criar, editar, duplicar, arquivar, reordenar), limites, recursos liberados,
   excedente; cada mudança de preço cria **nova versão de preço**; assinantes ficam na versão deles.
   Semente com os 3 planos da seção 3.6.
4. **Tenants:** cadastro com validação de CNPJ/CPF (dígitos) e endereço completo, slugs reservados,
   modos de cobrança (padrão, preço personalizado, desconto, cortesia com término) com autor e motivo;
   **máquina de estados** `pending_payment → provisioning → active → suspended → canceled → deleted`
   com transições válidas explícitas e registro de autor/motivo.
5. Conferir documentação atual da **API do Easypanel** (`/api`, `openapi.json`) → `docs/integracoes/easypanel.md`.
6. **Orchestrator:** interface + `DockerLocalOrchestrator` (dockerode: rede isolada por silo, Postgres,
   engine, labels de roteamento no Traefik de dev) + `EasypanelOrchestrator` (projeto `t-<slug>`, Postgres
   com backup, app, domínio, env, limites de CPU/memória, start/stop/restart/update/destroy).
7. **Provisionamento idempotente** em passos persistidos (seção 3.3, com o ajuste do SNS do risco 1),
   retomável do passo que falhou, com tela de progresso. Nesta fase os passos AWS são um adaptador fake;
   o real entra na Fase 5.
8. **Servidores e capacidade:** cadastro (URL + token criptografado), medição de CPU/RAM/disco, bloqueio
   de provisionamento acima de 80% de RAM ou disco, escolha automática do servidor.
9. **Monitoramento:** coleta de `/internal/health` a cada 60 s, heartbeat passivo com alerta após 3 min,
   alertas no painel.
10. UI do master: login/2FA, planos, tenants (lista, detalhe, ações), servidores, provisionamento, alertas.

Critérios de aceite:

- [x] Teste E2E: criar tenant em cortesia no master → `DockerLocalOrchestrator` sobe um silo real local →
      `/internal/health` verde → bootstrap cria o owner → login no console do silo funciona (`pnpm e2e`).
- [x] Matar o provisionamento no meio e reexecutar continua do passo que falhou (teste de integração).
- [x] **Teste de contrato** do `EasypanelOrchestrator` contra o `openapi.json` do Easypanel (requisições
      geradas validadas pelo schema, com o arquivo versionado em `infra/easypanel/`).
- [x] Testes unitários da máquina de estados cobrindo todas as transições válidas e inválidas.
- [x] Mudança de preço de plano não altera tenants existentes (teste de integração).
- [x] Login sem 2FA é impossível (teste).

### Resultado da Fase 2 (2026-12-24)

- **Verificação:** `pnpm verify` verde (159 testes unitários; 36 de integração com PostgreSQL 18 real, 27 deles
  do master) e `pnpm e2e` verde em ~35 s.
- **E2E (`tools/e2e`, Playwright):** sobe o build de produção do master contra um banco descartável do compose,
  cria o owner pela CLI e, no navegador: login + configuração do 2FA (o teste faz o papel do autenticador) →
  cadastro de cliente em cortesia → o provisionamento sobe Postgres e engine reais no Docker → cliente "Ativo"
  → o email de boas-vindas chega ao Mailpit → ativação da conta em `http://<slug>.localhost` (Traefik) → sair e
  entrar de novo no console. Silos do E2E (prefixo `e2e-`) são removidos no fim; `E2E_KEEP_SILO=1` os mantém.
  Roda também no CI, num job próprio.
- **Onde estão os critérios:** máquina de estados em `apps/master/src/tenants/state-machine.test.ts`; preço,
  planos e tenants em `tenants.int.test.ts`; 2FA, rate limit, CSRF, papéis e audit log somente inclusão em
  `auth.int.test.ts`; provisionamento (falha, processo morto no meio, concorrência, capacidade, heartbeat,
  alertas) em `provisioning.int.test.ts`; contrato do Easypanel em `easypanel.contract.test.ts`.
- **Diferenças em relação às tarefas acima:**
  - o heartbeat do engine vai para `/internal/heartbeat` (assinado com o segredo do silo), não para `/api`;
  - o engine ganhou nesta fase o mínimo para o critério de aceite: `POST /internal/bootstrap` (idempotente),
    ativação da conta por link de uso único e login no console com sessão, cookie `HttpOnly` e CSRF;
  - helpers comuns (banco, senhas argon2id, TOTP, cofre de segredos, problem+json) foram para `packages/server-kit`.
- **Limitações conhecidas (entram nas fases indicadas):**
  - passos AWS do provisionamento são um adaptador fake até a Fase 5;
  - o fim da cortesia (converter ou suspender) e toda a cobrança dependem do Asaas (Fase 3);
  - suspender/limitar no engine (`/internal/suspension`, `/internal/limits`) chega com o produto, na Fase 4;
  - o `EasypanelOrchestrator` passou no teste de contrato, mas três pontos só se confirmam num Easypanel real
    (`docs/integracoes/easypanel.md`, seção "O que a especificação NÃO garante"), antes da Fase 10.

## Fase 3 — Master: Asaas e vendas

Tarefas:

1. Conferir documentação atual do **Asaas** (clientes, assinaturas, cobranças, `invoiceUrl`, PIX, NFS-e de
   assinatura e avulsa, webhooks, alteração de cobranças pendentes, crédito) → `docs/integracoes/asaas.md`.
2. Cliente Asaas: base URL por ambiente, header `access_token`, `User-Agent`, chave criptografada, busca
   antes de criar cliente (CPF/CNPJ ou `externalReference`).
3. Assinaturas por modo de cobrança; cortesia sem assinatura e sem NFS-e.
4. **Webhook** `POST /webhooks/asaas`: valida `asaas-access-token`, persiste pelo `id` com unique, responde
   200 na hora, processa em fila; monitora fila pausada; **reconciliação diária**.
5. **NFS-e:** configuração fiscal no master, `invoiceSettings` em cada assinatura, nota de cobranças avulsas,
   eventos `INVOICE_AUTHORIZED`/`INVOICE_ERROR` com alerta.
6. **Pró-rata** (seção 3.6.1) como função pura em `packages/shared`, com simulação e aplicação (upgrade:
   cobrança avulsa vencendo em 3 dias; downgrade: verificação de uso + crédito na próxima fatura).
7. **Régua:** lembretes D-3/D0, suspensão em `PAYMENT_OVERDUE`, lembrete semanal, reativação imediata em
   `PAYMENT_CONFIRMED`/`PAYMENT_RECEIVED`, prazo extra por cliente, parada do engine após N dias.
8. **Excedentes:** fechamento mensal a partir do uso diário dos engines; cobrança avulsa com NFS-e.
9. Dashboard financeiro (MRR, status dos clientes, churn, receita prevista, inadimplência) e margem por
   cliente/plano com alerta de margem negativa.
10. **Site Astro:** páginas, SEO (metadados, sitemap, Open Graph), planos vindos de `GET /public/plans`,
    checkout em 5 etapas (CNPJ/CPF, CEP → endereço, subdomínio com checagem em tempo real, Turnstile,
    rate limit), redirecionamento para a página de pagamento do Asaas, página "preparando sua conta".
11. Carrinho abandonado: lembretes em 1 h e 24 h, limpeza em 7 dias.

Critérios de aceite:

- [x] **E2E** checkout no site → pagamento → webhook → provisionamento automático → console acessível,
      contra o **Asaas fake** HTTP local. ⚠️ A mesma rodada no **sandbox real** do Asaas depende da chave
      `$aact_hmlg_...` do dono (ver "Resultado da Fase 3").
- [x] Mesmo evento de webhook entregue duas vezes produz um único efeito (teste).
- [x] Atraso suspende (tela de bloqueio, API 402); pagamento reativa na hora. "Envios parados" vale a partir
      da Fase 5 (o envio ainda não existe; o bloqueio do engine já cobre `/v1` e o console).
- [x] Pró-rata com casos de borda testados: último dia do ciclo, troca no mesmo dia, mensal↔anual,
      desconto ativo, preço personalizado, cortesia.
- [x] Reconciliação corrige uma divergência forçada (teste de integração com fake do Asaas).
- [ ] NFS-e autorizada em ambiente sandbox para assinatura e para avulsa: fluxo testado contra o fake
      (autorizada e com erro → alerta); a confirmação no sandbox real fica com a chave do dono.

### Resultado da Fase 3 (2026-12-24)

- **Verificação:** `pnpm verify` verde e `pnpm e2e` verde (2 fluxos: cortesia e checkout pelo site).
- **Master:** cliente Asaas (`src/asaas/client.ts`) e fake completo (`fake.ts`, servidor HTTP em
  `fake-server.ts`, fora do build de produção); configurações da plataforma no painel (chave cifrada, webhook
  com token próprio, dados fiscais da NFS-e com busca de serviço municipal, régua e custos); assinaturas por
  modo de cobrança; webhook idempotente com fila (pg-boss) e reconciliação diária; régua (D-3, D0, suspensão
  em `PAYMENT_OVERDUE`, lembrete semanal, prazo extra, parada do engine após N dias, reativação imediata);
  pró-rata com simulação no painel; excedente mensal; NFS-e com alertas; dashboard financeiro e margem por
  cliente/plano com alerta de margem negativa; carrinho abandonado; **migrar assinantes** para o preço atual
  (aviso por email com antecedência configurável, padrão 30 dias; aplicação no job diário).
- **Engine:** suspensão vinda do master (`/internal/suspend`, `/internal/resume`, `/internal/limits`), 402 em
  `/v1` e no console, tela de bloqueio com a fatura (PIX copia e cola, QR, boleto) e exportação LGPD liberada.
- **Site (`apps/site`):** início, recursos, planos (da API pública, com alternância mensal/anual e tabela
  comparativa), dúvidas, contato, termos, privacidade e DPA; SEO (metadados, canônica, Open Graph, sitemap
  sem as páginas de fluxo). Checkout em 3 telas que cobrem as 5 etapas da espec. (plano/ciclo → empresa com
  CNPJ/CPF validado e CEP → subdomínio em tempo real + termos + Turnstile → fatura do Asaas → "preparando sua
  conta"), com o token do pedido só no navegador do comprador.
- **Decidido por padrão (revisável pelo dono):**
  - preços e limites da semente são os da espec. (seção 3.6);
  - plano com teste grátis provisiona na hora; a 1ª cobrança vence no fim do teste;
  - cortesia que vence sem regra própria: **suspender** (configurável em Configurações → Régua);
  - crédito de downgrade é abatido das próximas cobranças da assinatura (a cobrança é editada ou removida);
  - pró-rata abaixo de R$ 5,00 vai para a próxima fatura em vez de virar cobrança avulsa (configurável);
  - corpo de webhook inválido recebe 200 (com log) para não interromper a fila do Asaas;
  - textos legais são **modelos**: preencher razão social, CNPJ e endereço em `apps/site/src/lib/config.ts`
    e revisar com advogado antes de publicar.
- **Pendências do dono:** chave do sandbox do Asaas para o E2E real e a NFS-e de sandbox; chave do site e
  secreta do Turnstile para produção; dados fiscais reais (código de serviço, ISS, regime).

## Fase 4 — Engine: núcleo

Tarefas:

1. Banco do engine: workspaces, usuários, membros, permissões granulares, sessões, chaves de API,
   audit log (só inclusão), contatos, campos personalizados, listas, inscrições, consentimentos, hashes de
   supressão.
2. Auth: senha ou código mágico, 2FA TOTP com 10 códigos de recuperação, 2FA obrigatório opcional pelo owner.
3. Permissões de leitura/escrita por recurso, checadas no service; 403 nomeando a permissão.
4. Chaves de API por workspace (escopo, último uso, revogação; segredo só mostrado na criação, guardado como hash).
5. Contatos: CRUD, campos personalizados, **importação CSV** (mapeamento, prévia, validação, relatório),
   lote pela API, consentimento de rastreamento separado (abertura/clique), exportação e exclusão LGPD com
   hash com chave.
6. Listas públicas/privadas, double opt-in, status de inscrição, formulário público com rate limit;
   **nada reinscreve automaticamente um descadastrado**.
7. Central de preferências com link assinado, descadastro com confirmação por clique, desfazer.
8. API interna completa no engine (health, usage, limits, suspend/resume, support-session, announcements,
   bootstrap) + heartbeat e uso diário para o master; **limites do plano** aplicados (suave 80/100%, rígido).
9. Console: login, workspaces, membros, chaves, contatos, listas, audit log, tela de bloqueio por suspensão,
   página de plano e uso; impersonação de suporte com registro visível ao cliente.

Critérios de aceite:

- [x] Testes de permissão: cada rota/recurso recusa sem a permissão certa (tabela de casos).
- [x] Importação CSV de 50 mil linhas com relatório de erros, em tempo aceitável (medido e registrado).
- [x] Contato excluído e reimportado continua descadastrado/suprimido (teste).
- [x] Impersonação aparece no audit log do cliente e do master (teste E2E).
- [x] Suspensão retorna 402 na API e bloqueia o console, exceto exportação LGPD.

### Resultado da Fase 4 (2026-12-24)

- **Verificação:** `pnpm verify` verde; `pnpm e2e` verde (o fluxo da cortesia agora segue pelo console:
  contato, lista, inscrição, importação CSV pelo worker do silo, chave de API usada na `/v1` e entrada do
  suporte, conferida no histórico do cliente no master e no registro de atividades do silo).
- **Importação de 50 mil linhas:** medida em **34,5 s e 36,0 s** (PostgreSQL 18 em container, notebook de
  desenvolvimento), com relatório de erros por linha; o teste (`import-50k.int.test.ts`) falha acima de 180 s.
- **Engine:** acesso por senha ou código por email, 2FA TOTP com 10 códigos de recuperação e 2FA obrigatório
  pelo owner; sessões com revogação; workspaces; membros com permissões de leitura/escrita por recurso em cada
  workspace; chaves de API por workspace (hash, último uso, revogação; ninguém cria chave com mais poder do que
  tem); registro de atividades só de inclusão (gatilho no banco) com retenção por workspace; contatos com campos
  personalizados, linha do tempo, consentimento de rastreamento separado (abertura/clique), exportação e
  exclusão LGPD (a supressão fica por hash com chave); **lote pela API** (`POST /v1/contact-batches`, até 1000
  por chamada, resultado item a item); importação CSV (prévia, mapeamento sugerido, UTF-8 ou Latin-1, fila
  pg-boss, relatório); listas públicas/privadas com confirmação dupla; formulário público (JSON com CORS ou
  HTML, Turnstile opcional por workspace, rate limit); central de preferências, descadastro em um clique
  (`List-Unsubscribe=One-Click`) e desfazer em 48 h; ninguém é reinscrito sem pedido explícito, e quem marcou
  spam não volta; limites do plano (aviso em 80/100%, bloqueio rígido com 422); uso diário enviado ao master.
- **API interna nova:** `GET /internal/usage`, `POST /internal/support-session`, `POST /internal/announcements`;
  no master, `POST /internal/billing-summaries` (o console mostra faturas e notas fiscais ao owner).
- **Master:** acesso de suporte ao console do cliente com motivo obrigatório (link de uso único, 15 min,
  registrado nos dois lados); comunicados aos clientes com período e severidade (enviados na hora e de novo no
  job diário, para silos que estavam fora do ar).
- **Console do cliente:** reescrito com rotas (TanStack Router): visão geral, contatos, listas (com o HTML do
  formulário), importação, campos, chaves, registro de atividades, workspaces, equipe, plano e uso (com
  faturas), minha conta (2FA, sessões, exportação); faixa de suporte e de comunicados; tela de bloqueio.
- **Decidido por padrão (revisável pelo dono):**
  - inscrição vinda da importação ou do console com "dispensar confirmação" vale como confirmada (o texto da
    tela lembra de importar só quem consentiu);
  - comunicado crítico não pode ser dispensado no console; os demais somem por navegador;
  - em dev, os silos mandam email do sistema (código de acesso, convites, confirmação) pelo Mailpit via
    `SILO_SMTP_URL`; em produção isso passa ao SES na Fase 5.

## Fase 5 — Engine: envio

Tarefas:

1. Conferir documentação atual da **AWS** (SES v2: identidades, Easy DKIM, MAIL FROM, configuration sets,
   **tenants**, cotas; IAM; SNS e validação de assinatura) → `docs/integracoes/aws-ses.md`.
2. Recursos AWS por cliente no provisionamento (configuration set, tenant SES, tópico SNS, IAM restrito) e
   remoção no desprovisionamento; conta e configuration set próprios para os emails da plataforma.
3. `SendingAdapter` com implementação SES (todo envio informa tenant e configuration set) e fake para dev
   (Mailpit).
4. **Assistente de domínio em 3 passos:** cria identidade e associa ao tenant SES, lê NS/MX/SPF/DMARC e
   identifica o gerenciador de DNS, recusa domínios gratuitos e domínios de outro cliente (registro global
   no master), mostra registros com copiar, instruções por provedor, "enviar para meu técnico",
   verificação periódica com aviso por email; remetentes por domínio verificado; aquecimento automático.
5. Templates: árvore JSON de blocos → MJML → HTML; editor visual (dnd-kit) com prévia desktop/mobile e modo
   MJML; Liquid com escape por padrão e erro que bloqueia envio; versões; texto puro; preheader; teste.
6. Transacional `POST /v1/transactional/send` com idempotência por `external_id` sob concorrência,
   anexos (inclusive inline com `content_id`), cc/bcc/reply-to, metadados.
7. Filas separadas marketing × transacional com prioridade; throttling justo pela cota da conta + taxa por
   cliente; circuit breaker.
8. Rastreamento: pixel e redirecionamento assinado, consentimento, links não rastreados, domínio de
   rastreamento por workspace.
9. Eventos SNS validados: entrega, bounce hard/soft, reclamação, rejeição → supressão.
10. Histórico de mensagens filtrável e painel "Saúde do envio".

Critérios de aceite:

- [x] Teste: o engine recusa envio com "De" de domínio não verificado ou de outro cliente; teste de
      integração (em conta AWS de teste, se autorizado) mostra o SES recusando o mesmo caso.
      _(parte do engine e do registro global feita; a parte na conta AWS de teste depende de autorização.)_
- [x] Duas chamadas simultâneas com o mesmo `external_id` geram um envio e o mesmo id de mensagem.
- [x] Transacional não espera campanha grande (teste de fila com prioridade).
- [x] Liquid com erro não envia e mostra o erro na prévia.
- [x] Hard bounce simulado suprime o contato.
- [x] Mensagem SNS com assinatura inválida é rejeitada.

### Resultado da Fase 5 (2026-12-24)

- **Verificação:** `pnpm verify` verde; `pnpm e2e` verde. O fluxo do console agora também verifica um
  domínio (SES fake do master), cadastra remetente, cria template transacional com prévia, cria a notificação
  e envia por `POST /v1/transactional/send` (202; a repetição com o mesmo `external_id` devolve 200 e
  `duplicate: true`); o email chega ao Mailpit e o evento aparece na linha do tempo da mensagem.
- **Testes novos:** `sending.int.test.ts` (12, PostgreSQL real) cobre os critérios acima, com anexo inline,
  cc/bcc, rastreamento (pixel e clique), 403 por permissão, confirmação da assinatura SNS, assinatura inválida
  e tópico de outro cliente; `sending.test.ts` (prioridade, troca de taxa, circuit breaker, aquecimento, DNS,
  rastreamento); no master, 4 testes de integração do registro global de domínios, do relay de emails de
  sistema e da pausa do envio.
- **Master:** por cliente, tenant SES + configuration set + tópico SNS (com política para o SES) + usuário IAM
  restrito, criados no provisionamento e removidos no desprovisionamento; `SES_MODE=fake` (padrão) não chama
  a AWS. Registro global de domínios (`/internal/sending-domains`: 409 se já é de outro cliente), pausa e
  retomada do envio pelo suporte com motivo, painel de envio no cliente. Emails de sistema dos silos em
  produção saem pelo master (`/internal/system-emails`, com limite por silo).
- **Engine:** assistente de domínio (NS/MX/SPF/DMARC atuais, provedor identificado, instruções por provedor,
  "enviar para meu técnico", verificação a cada 5 min com aviso por email); remetentes; templates em blocos
  (editor com arrastar e soltar) ou MJML, Liquid com escape e erro com parte e linha, versões, prévia
  computador/celular, envio de teste; notificações transacionais; filas separadas com prioridade, limite pela
  taxa da conta, circuit breaker e aquecimento por idade do domínio; eventos do SES (entrega, bounce
  permanente/temporário, reclamação, rejeição, atraso) com supressão; histórico de mensagens e "Saúde do
  envio".
- **Decidido por padrão (revisável pelo dono):**
  - `track_without_consent = true`: quem ainda não registrou escolha é rastreado (a escolha registrada sempre
    vale). Rever com o jurídico (LGPD);
  - política IAM com `tenant/*` até confirmar a chave `ses:TenantName` numa conta de teste;
  - região `sa-east-1`; o master recebe as credenciais da AWS por variável de ambiente (`SES_MODE=aws`,
    `AWS_ACCOUNT_ID`).

## Fase 6 — Engine: campanhas

Tarefas: audiência (listas + segmento), remetente, template, UTM, agendamento com fuso; teste A/B com amostra,
espera e vencedor automático/manual; estados e pausar/retomar/cancelar no meio; fila durável com retentativa e
backoff ("enviado" = aceito pelo provedor); falhas guardadas 7 dias com reenvio; relatório com funil,
listas por etapa e cliques por link (total e únicos); campanha sem rastreamento mantendo UTM;
`List-Unsubscribe` + `List-Unsubscribe-Post` (RFC 8058).

Critérios de aceite:

- [x] Campanha de 100 mil destinatários (Mailpit/fake) pausada no meio e retomada sem duplicar nem perder.
- [x] A/B escolhe a vencedora pela métrica configurada e envia o restante (teste com relógio controlado).
- [x] Cabeçalhos de descadastro one-click presentes e funcionais.

### Resultado da Fase 6 (2026-12-24)

- **Verificação:** `pnpm verify` verde; `pnpm e2e` verde (o fluxo do console agora cria um template de
  marketing e uma campanha para a lista, envia, confere no Mailpit o corpo com "Cancelar inscrição" e os
  cabeçalhos `List-Unsubscribe` / `List-Unsubscribe-Post`, e espera "Concluída" no relatório).
- **100 mil destinatários:** `broadcasts.int.test.ts` pausa a campanha **no meio de um lote** (no envio
  31.234), confere que nada mais sai enquanto pausada, retoma e termina com 100.000 envios, um por
  destinatário. Medido em **133 s** (Windows + Docker Desktop, adaptador fake; o limite do teste é 400 s).
- **Desenho:** a audiência é congelada no início em `broadcast_recipients`, que é a fila durável; cada job
  processa um lote (cerca de um minuto no ritmo do plano, até 500), pega os pendentes com
  `FOR UPDATE SKIP LOCKED` e grava o resultado a cada 100 envios num comando só. Pausa e cancelamento valem no
  próximo ponto de gravação; o que não saiu volta para `pending`. Lote de worker que caiu volta à fila
  depois de 10 min. Retentativa com backoff (30 s, 1 min, 2 min... até 6 tentativas); "enviado" é o que o
  provedor aceitou. Falhas ficam 7 dias com reenvio (`POST /v1/broadcasts/{id}/retries`).
- **API:** `/v1/broadcasts` (CRUD), `PUT /v1/broadcasts/{id}/state` (`sending`, `scheduled` com
  `scheduled_at` ou `scheduled_local` + `timezone`, `paused`, `canceled`, `draft`),
  `PUT /v1/broadcasts/{id}/winner`, `GET /v1/broadcasts/{id}/report` (funil, por variação, cliques por link
  com totais e únicos), `GET /v1/broadcasts/{id}/recipients?stage=` e `POST /v1/audience-estimates`.
- **Teste A/B:** 2 a 4 variações (template e/ou assunto), amostra de 2% a 50% dividida igualmente, espera de
  1 a 168 h, vencedora por abertura, clique ou escolha manual; empate fica com a primeira variação.
- **Conteúdo:** UTM nos links (também sem rastreamento), rodapé de descadastro quando o template não traz o
  link (`{{ unsubscribe_url }}` e `{{ preferences_url }}` disponíveis no Liquid), descadastro atribuído à
  campanha no relatório. O Liquid do template é interpretado uma vez por lote.
- **Console:** lista de campanhas, edição (listas com contagem ao vivo, remetente, variações, teste A/B, UTM,
  rastreamento), enviar agora, agendar com fuso, pausar, retomar, cancelar, reenviar falhas, escolher a
  vencedora e relatório com quem chegou a cada etapa.
- **Decidido por padrão (revisável pelo dono):**
  - a audiência desta fase é por listas; o filtro por segmento entra com os segmentos na Fase 7;
  - com mais de uma lista, o link de descadastro tira o contato de todas as listas da conta (com uma lista,
    só dela);
  - o HTML de campanha não é guardado por destinatário (só os links, para o redirecionamento do clique).

## Fase 7 — Engine: inteligência

Tarefas: construtor de segmentos em árvore E/OU (campos, listas, atividade de email, eventos/metas com
negação e janelas de tempo), cálculo em segundo plano com contagem ao vivo e recálculo; API de eventos em
lote; linha do tempo do contato; automações em canvas (gatilhos, passos, condições de entrada, "uma vez"/
"toda vez"), motor de jornadas durável, estatísticas por passo.

Critérios de aceite:

- [x] Segmentos com negação temporal ("não comprou nos últimos 30 dias") corretos em testes com relógio fixo.
- [x] Jornada de 3 passos com espera, ramificação e webhook roda até o fim; pausa mantém as jornadas.
- [x] Passo "adicionar à lista" não reinscreve descadastrados.

### Resultado da Fase 7

- **Prova:** `automations/intelligence.int.test.ts` (PostgreSQL real, relógio fixo) cobre:
  - eventos em lote: criação de contatos, idempotência por `id`, erros por item, linha do tempo;
  - segmento "não fez `purchase` nos últimos 30 dias": 2 membros hoje, 3 depois de avançar 25 dias e recalcular;
  - jornada de 3 passos (espera → condição → webhook ou "adicionar à lista"): a pausa mantém as jornadas;
    webhook com 503 e depois 200, com assinatura HMAC válida; o contato descadastrado continua descadastrado;
  - envio de email com `List-Unsubscribe`, saída por meta, modos "uma vez" e "toda vez";
  - gatilho por data uma vez por dia e limite de automações ativas do plano (422);
  - gatilhos "entrou no segmento" e "campo mudou", e campanha filtrada por segmento.
- **Segmentos:** árvore E/OU com até 5 níveis e 50 condições sobre:
  - campos padrão e personalizados;
  - listas (com status);
  - atividade de email (por campanha ou janela);
  - eventos (contagem, soma de `value_cents`, propriedades).

  A árvore vira SQL com colunas de uma lista fechada e valores sempre como parâmetros. Datas relativas usam
  o relógio da aplicação: dias de calendário em `America/Sao_Paulo` para campos de data, janela móvel para
  eventos e emails. O cálculo roda em segundo plano (`segment-refresh`); mudanças em contatos, listas,
  eventos e rastreamento marcam os segmentos como "sujos", e o agendador recalcula a cada minuto (os
  segmentos com datas relativas, todo dia). Prévia ao vivo com limite de 5 s.

- **API:** `/v1/segments` (CRUD), `/v1/segments/{id}/members`, `POST /v1/segment-previews`,
  `POST /v1/events` (até 500, 202), `GET /v1/event-names`, `/v1/automations` (CRUD),
  `PUT /v1/automations/{id}/state`, `GET /v1/automations/{id}/stats`, `GET /v1/automations/{id}/journeys`
  e `GET /v1/journeys/{id}`. Campanhas aceitam `segment_id`.
- **Motor de jornadas:**
  - **Entrada:** os sinais (lista, segmento, evento, atividade de email, campo, data) gravam a entrada na
    mesma transação de quem os gerou, por isso a entrada é durável.
  - **Execução:** cron de 1 min mais um laço de 5 s pegam as jornadas vencidas com `FOR UPDATE SKIP LOCKED`.
    Cada passo é uma transação e fica registrado em `journey_steps`.
  - **Email:** o envio usa a fila de mensagens com id idempotente.
  - **Webhook:** assinado (`x-argos-signature: v1=HMAC(segredo, ts.corpo)`), com 5 tentativas e backoff e
    proteção SSRF na resolução DNS (`security/outbound.ts`, ADR-0012).
  - **Edição:** com a automação ativa, mudar o fluxo exige pausar.
- **Console:**
  - construtor de condições compartilhado;
  - segmentos com contagem ao vivo e membros;
  - automações num canvas (`@xyflow/react`, MIT) com estatísticas por passo e histórico de cada jornada;
  - filtro por segmento na campanha.
- **Decidido por padrão (revisável pelo dono):**
  - email de automação sem lista definida só é pulado se o contato saiu de todas as listas;
  - "toda vez" não abre uma segunda jornada enquanto a anterior do mesmo contato está ativa;
  - "remover da lista" apaga só inscrições ativas ou pendentes (o histórico de descadastro fica);
  - lista com confirmação dupla: o passo "adicionar" cria a inscrição pendente e manda o email de confirmação;
  - meta = um evento que encerra a jornada com `exit_reason = goal`;
  - gatilhos por data rodam uma vez por dia;
  - `OUTBOUND_ALLOW_PRIVATE_NETWORKS` existe só para dev/testes e é recusado em produção.

## Fase 8 — Engine: IA

Tarefas:

1. Carregar a skill `claude-api`; conferir docs atuais de MCP (Streamable HTTP, autorização OAuth 2.1),
   OpenAI e `@google/genai` → `docs/integracoes/ia.md`.
2. **Camada única de ferramentas** (schema Zod, permissão, nível de risco, anotações MCP), chamando os
   mesmos services da API; `prepare_*` + `confirm` com token de uso único e curta validade.
3. Servidor MCP em `/mcp` (OAuth 2.1 para claude.ai/ChatGPT; Bearer com chave de API para Claude Code,
   Cursor, n8n); rate limit; audit log "via MCP (nome do cliente)"; página "Conectar sua IA".
4. Assistente embutido: adaptadores Anthropic, OpenAI, Gemini e compatível com OpenAI (URL base com
   proteção SSRF); BYOK criptografado; loop de ferramentas próprio com cartão "Confirmar"; requisitos
   específicos da Claude listados na seção 5.15, confirmados na skill.
5. Master: catálogo de modelos (via API de modelos de cada provedor), uso por cliente, chave geral, alertas.

Critérios de aceite:

- [x] Testes provam que **nenhuma ação sensível executa sem `confirm`**, que um token de confirmação não é
      reutilizável nem vale para outra ação, e que a IA nunca excede as permissões do usuário/chave.
- [x] Teste de injeção: conteúdo de contato com instruções maliciosas não muda o comportamento das ferramentas.
- [ ] MCP testado de verdade com claude.ai, ChatGPT e Claude Code (roteiro e resultado registrados).
      **Pendente:** exige silo com URL pública e HTTPS (homologação da Fase 10). O fluxo OAuth e o
      transporte estão cobertos por testes de integração.
- [x] Nenhuma ferramenta devolve segredo (teste sobre todas as saídas).

### Resultado da Fase 8

- **Prova:** dois arquivos de teste no engine e um bloco no master.
  - `ai/ai.int.test.ts` (21 testes, PostgreSQL real, provedor roteirizado) cobre:
    - cartão de confirmação: nada executa antes do clique, o modelo nunca vê o token, o cartão não é
      reutilizável, quem recusa encerra a ação e outra pessoa não confirma;
    - injeção: contato com instruções maliciosas faz o modelo tentar `confirm_action`, que não existe
      no assistente, e nada é executado;
    - limite de permissões (membro só leitura);
    - MCP com chave: 401 com `resource_metadata`, `Origin` recusado, lista filtrada, token preso à ação,
      à credencial e ao canal, uso único, cliente legado com `initialize`;
    - OAuth completo: DCR, PKCE, escopo limitando até o owner, refresh com rotação, revogação,
      expiração de 1 h;
    - IA desligada no workspace;
    - nenhuma ferramenta de leitura devolve segredo.
  - `ai/ai.test.ts` cobre o sanitizador de schema para o modo estrito, os redirecionamentos OAuth e o
    formato do pedido à Claude (fetch simulado).
  - O master testa a chave geral e o bloqueio por cliente chegando ao silo, e o alerta de pico de consumo.
- **MCP** (`/mcp`, revisão 2026-07-28 mais clientes legados, SDK oficial v2): servidor de autorização
  próprio (`/oauth/*`, `/.well-known/*`) e tela de consentimento no console.
- **Ferramentas:**
  - 15 de leitura;
  - 8 de escrita, que só criam rascunhos;
  - 5 ações sensíveis com `prepare_*` mais confirmação: `confirm_action` no MCP, cartão no assistente.
- **Assistente:** Claude, OpenAI, Gemini e compatível com OpenAI, com a chave do cliente cifrada. Os
  modelos vêm da API de cada provedor. O painel funciona em todas as telas e manda o contexto da tela.
- **Master:** chave geral, catálogo de provedores com modelo sugerido (Claude `claude-opus-5-5`), bloqueio
  por cliente, uso de 30 dias e alerta `ai_usage_spike`.
- **Detalhes e fontes:** [docs/integracoes/ia.md](integracoes/ia.md).

## Fase 9 — Engine: ecossistema

Tarefas: webhooks de saída (HMAC, retentativa com backoff, histórico, teste, desativação automática, 410,
reivindicação por um único worker), gerenciador de arquivos com URL pré-assinada, retenção de dados por
workspace, marca própria por tenant, domínio próprio do console, configuração automática de DNS via
Cloudflare, Turnstile.

Critérios de aceite:

- [x] Entrega de webhook não duplica com 2 workers concorrentes (teste de integração).
- [x] URL de webhook para IP privado/metadata é recusada (teste SSRF).
- [x] Retenção apaga o que deve e nada além (teste com relógio fixo).

### Resultado da Fase 9

- **Prova:** quatro arquivos de integração no engine (PostgreSQL real) e testes no master.
  - `webhooks/webhooks.int.test.ts` (11 testes):
    - dois workers concorrentes entregam 30 webhooks sem duplicar (`FOR UPDATE SKIP LOCKED`);
    - metadata da nuvem é recusada sempre; IP privado, loopback e nomes locais na política estrita;
    - assinatura HMAC conferida; backoff (1 min, 5 min…); 410 desativa; falhas por mais de 24 h desativam;
    - filtro por lista; eventos de email; 403 com `required_permission`.
  - `retention/retention.int.test.ts`: relógio fixo, contagens exatas por tipo, segunda execução apaga zero,
    supressão preservada, relatório da campanha congelado antes de apagar as mensagens.
  - `files/files.int.test.ts`: cota do plano, tipo recusado, objeto maior que o declarado descartado,
    uploads abandonados limpos e um teste com **SeaweedFS real** (PUT pré-assinado, HEAD, GET).
  - `silo/branding.int.test.ts`: marca só com o recurso do plano, domínio do console
    (pendente → ativo → troca → 409 → remoção) e Cloudflare (registros criados, conflito, DMARC mantido, token
    fora do log).
  - Master: rota interna `PUT /internal/console-domain` (assinatura, 409 para domínio de outro cliente) e
    teste de contrato do Easypanel para o domínio próprio.
- **Webhooks:** 15 eventos (contatos, inscrições e email), saída transacional (gravada na mesma transação do
  evento), 7 tentativas, histórico com reenvio, teste e troca de segredo.
- **Arquivos:** upload direto no bucket S3 (SeaweedFS em dev), link permanente `/f/<id>/<nome>` (CDN opcional).
- **Retenção:** por workspace e por tipo de dado; para mensagens vale o menor entre o workspace e o plano.
- **Marca própria e domínio do console:** cores e logo no console e nas páginas públicas; CNAME verificado
  pelo engine e roteamento criado pelo master no Easypanel.
- **Cloudflare:** [docs/integracoes/cloudflare.md](integracoes/cloudflare.md). Turnstile já existia desde a
  Fase 4 (formulários públicos).
- **A confirmar num Easypanel real:** certificado do domínio próprio e `deleteDomain`
  ([easypanel.md](integracoes/easypanel.md)).

## Fase 10 — Produção

Tarefas: runbook `docs/runbooks/producao-easypanel.md`; homologação `argos-staging`; implantação; backup e
**restauração testados**; hardening; medição de RAM/CPU por silo ocioso e ativo → capacidade real; teste
de carga de envio; publicação de imagens no GHCR; primeiro cliente real.

Critérios de aceite:

- [x] Restauração de backup de um silo executada e cronometrada (local; repetir na homologação).
- [x] Capacidade medida registrada e refletida no master (local; repetir na homologação).
- [ ] Fluxo completo em homologação com Asaas sandbox e SES no domínio de teste. **Depende do dono:** VPS,
      Easypanel, contas AWS/Asaas/Cloudflare e o domínio.

### Resultado da Fase 10 (parte local)

- **Runbook:** [docs/runbooks/producao-easypanel.md](runbooks/producao-easypanel.md) cobre homologação,
  servidor principal, DNS, servidores extras, atualização em ondas, backups e restauração, hardening e
  capacidade.
- **Imagens no GHCR:** workflow `release.yml` publica engine e master a cada tag `v*`
  (`X.Y.Z`, `X.Y`, `sha-…`). O master passa a credencial do registry ao Easypanel
  (`ENGINE_REGISTRY_USERNAME/PASSWORD`).
- **Versões do engine (seção 3.7):** registro de versões, versão padrão para silos novos, rollout por
  cliente ou em ondas, um silo por vez conferido pelo health, **rollback automático** quando falha (a onda
  para e abre alerta crítico) e rollback manual por cliente. Teste: `engine-versions.int.test.ts`.
- **Forçar backup** (seção 3.2) pela página do cliente (`listDatabaseBackups` → `runDatabaseBackup`, com
  teste de contrato contra o openapi.json).
- **DNS da plataforma:** com vários servidores, o master cria o registro A `<slug>.<domínio>` → IP do
  servidor do silo na Cloudflare (teste unitário do cliente e de integração no provisionamento).
- **Backup e restauração:** `restore-drill.int.test.ts` faz `pg_dump -Fc` e `pg_restore` de um silo com
  200 mil contatos e compara todas as tabelas: dump 1,3 s (6,2 MB), restauração 2,6 s.
- **Capacidade:** `pnpm --filter @argos/engine measure:silo` sobe a imagem de produção com Postgres 18 e mede
  ocioso ~200 MiB, pico ~465 MiB (importação de 50 mil + API). Estimativa no runbook (~30 clientes num VPS
  de 12 GB). O master já usa a memória medida do servidor para parar de alocar acima de 80%.
- **Hardening:** cabeçalhos de segurança (HSTS com HTTPS, nosniff, frame-ancestors, Referrer-Policy,
  Permissions-Policy) no master e no engine.
- **A confirmar num Easypanel real:** formato da resposta de `listDatabaseBackups` (status dos backups no
  painel), certificado do domínio próprio, rede entre projetos (`MASTER_INTERNAL_URL`), unidades de
  `resources`.

## Fase 11 — Backlog

Conforme a seção 9-11 da especificação; priorização a combinar após o lançamento.
