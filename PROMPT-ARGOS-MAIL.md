# Argos Mail — Prompt de construção (cole numa conversa nova)

> Você vai construir do zero o **Argos Mail**: uma plataforma SaaS de email marketing e email transacional, vendida para empresas, com:
> - **isolamento total por cliente**;
> - **configuração de email simples**, com envio gerenciado pela plataforma, para que o cliente não precise entender de SMTP;
> - **integração nativa com IAs** (Claude, GPT, Gemini e outras), para que elas operem a conta do cliente;
> - um **Painel Master** para o dono da plataforma;
> - **cobrança integrada ao Asaas**.
>
> Trabalhe na pasta atual (`d:\PROJETOS-GITHUB\argos-mail`), que está vazia além deste arquivo.

---

## 0. Regras inegociáveis

### 0.1 Sala limpa (direitos autorais)
O Argos Mail é **software proprietário original**. Ele cobre o mesmo tipo de produto de plataformas existentes no mercado (Mailchimp, Brevo, Notifuse, Listmonk), mas **nenhum código, texto, tela ou desenho de API delas pode entrar aqui**.
- **Não** acesse, clone, baixe nem leia o código-fonte, as imagens Docker, os arquivos OpenAPI ou os assets do Notifuse (github.com/Notifuse) nem de qualquer outra plataforma de email. Esta especificação é a única referência de funcionalidades.
- **Não** reproduza o nome de rotas, os textos de interface, o layout de telas ou a estrutura de pastas de outros produtos. Desenhe tudo do seu jeito.
- A API do Argos Mail é **REST orientada a recursos**, por exemplo `POST /v1/contacts` e `GET /v1/broadcasts/{id}`. **Não** use o estilo RPC `recurso.acao`.
- Registre as decisões de arquitetura em `docs/adr/`. O histórico do git serve de prova de autoria independente.

### 0.2 Licenças de dependências
- Use **somente** dependências com licença permissiva: MIT, MIT-0, ISC, BSD-2/3, Apache-2.0, 0BSD e Unlicense.
- **Proibido:** GPL, LGPL, AGPL, SSPL, BSL/BUSL, Elastic License, "Commons Clause" e qualquer licença "source-available".
- Configure uma verificação automática de licenças no CI (por exemplo `license-checker-rseidelsohn` com allowlist) que **falhe o build** se uma dependência proibida entrar.

### 0.3 Método de trabalho ("sem erros")
1. **Antes de escrever código**, leia esta especificação inteira e entregue:
   - um `CLAUDE.md` com convenções, comandos e arquitetura;
   - um `docs/PLANO.md` com as fases, as tarefas e os critérios de aceite;
   - os ADRs iniciais.

   **Pare e peça minha aprovação** do plano.
2. Trabalhe **fase por fase** (seção 9). Ao fim de cada fase, **pare**, mostre o que foi feito e como testar, e espere meu OK para seguir.
3. Uma tarefa só está pronta quando **typecheck, lint, testes e build** passam, com a saída real dos comandos. Nunca diga que algo funciona sem ter rodado.
4. Testes:
   - unitários para a regra de negócio;
   - de integração com **PostgreSQL real** via Testcontainers;
   - E2E (Playwright) para os fluxos críticos: cadastro → pagamento → provisionamento → envio.
5. Em desenvolvimento:
   - email capturado pelo **Mailpit**, nunca envio real;
   - Asaas **sempre em sandbox**.
6. Se algo nesta especificação for ambíguo ou conflitante, **pergunte** antes de assumir. As decisões em aberto estão na seção 10.
7. Commits pequenos e descritivos. Não faça push sem eu pedir.
8. **APIs externas mudam; não confie na memória.**
   - Antes de escrever código que chama a API da Claude, **carregue a skill `claude-api`** e siga-a.
   - Para OpenAI, Gemini, MCP, Amazon SES e Asaas, consulte a documentação oficial atual antes de implementar.
   - Nunca invente nomes de modelos, parâmetros ou endpoints.

---

## 1. Visão geral da arquitetura

```
                         ┌──────────────────────────────────────────────┐
                         │              PAINEL MASTER                   │
                         │  (control plane — só o dono da plataforma)   │
                         │  clientes · planos · provisionamento ·        │
                         │  saúde · uso · financeiro (Asaas) · suporte   │
                         └───────┬───────────────────────┬──────────────┘
              API interna        │                       │  API + webhooks
              assinada (mTLS     │                       │
              ou HMAC)           │                ┌──────▼──────┐
        ┌────────────────────────┼──────────┐     │    ASAAS    │
        │                        │          │     └─────────────┘
 ┌──────▼──────────┐   ┌─────────▼───────┐  ...
 │ SILO Empresa A  │   │ SILO Empresa B  │
 │ engine (API +   │   │ engine          │
 │  workers + UI)  │   │ Postgres próprio│
 │ Postgres próprio│   │ chave própria   │
 │ chave própria   │   │ b.argosmail...  │
 │ a.argosmail...  │   └─────────────────┘
 └─────────────────┘
          ▲  Traefik (TLS automático Let's Encrypt, roteamento por subdomínio / domínio próprio)
```

- **Silo por cliente:** cada empresa cliente recebe sua própria stack:
  - container(es) do **engine**;
  - **seu próprio PostgreSQL**, num container dedicado;
  - sua própria chave de criptografia, seu subdomínio e, opcionalmente, um domínio próprio.

  Nenhum dado de cliente é compartilhado com outro cliente. Isolamento de dados, de processo e de falhas.
- **Painel Master:** uma aplicação separada, com banco próprio, que gerencia os silos. Ele **não** acessa o banco dos clientes diretamente: conversa com cada engine por uma **API interna autenticada**, com um segredo por cliente e assinatura HMAC com timestamp anti-replay.
- **Mesma imagem para todos:** o engine é uma imagem Docker única e versionada. O master decide qual versão roda em cada cliente, o que permite atualizar em ondas (canário).
- **Dentro de um silo:** o cliente pode ter vários **workspaces** (útil para agências), até o limite do plano.

### 1.1 Domínio: `argosmail.com.br`
| Endereço | O que é |
|---|---|
| `argosmail.com.br` e `www.` | Site de vendas, planos e checkout (seção 3.10) |
| `master.argosmail.com.br` | Painel Master |
| `<slug>.argosmail.com.br` | Console, API (`/v1`), MCP (`/mcp`), páginas públicas e rastreamento de cada cliente |
| Domínio próprio do cliente (opcional) | CNAME para o subdomínio dele, com certificado automático |
| `mail.argosmail.com.br` | Domínio de envio dos emails da plataforma (login, faturas, alertas) |

- **Slugs reservados** (não podem ser usados por clientes): `www`, `master`, `admin`, `api`, `app`, `mail`, `status`, `docs`, `blog`, `suporte`, `help`, `mcp`, `t`, `cdn`, `static`, `staging`.
- **DNS:** recomenda-se gerenciar o DNS de `argosmail.com.br` na **Cloudflare**. Assim dá para ter um registro curinga `*.argosmail.com.br` apontando para a VPS e um **certificado curinga** via desafio DNS. Isso evita emitir um certificado Let's Encrypt por cliente, que tem limite semanal por domínio.

### 1.2 Hospedagem: VPS com Easypanel
A produção roda na VPS do dono da plataforma, que já usa **Easypanel**. O Easypanel usa Docker Swarm e Traefik por baixo e tem uma **API REST** documentada (`https://<painel>/api`, com Bearer token; especificação em `https://easypanel.io/openapi.json`). Antes de implementar, confira na documentação atual os nomes e campos exatos dos endpoints.

- **Cada cliente vira um projeto no Easypanel** (`t-<slug>`), com rede Docker isolada. O projeto contém:
  - um serviço **app** com o engine, a partir da imagem Docker do registro privado;
  - um serviço **Postgres**.

  São criados pela API do Easypanel: projeto, serviço Postgres, serviço app, domínios, variáveis de ambiente, limites de CPU e memória por plano, e backup do banco.
- **Master e site de vendas** ficam num projeto separado (`argos-platform`).
- **Ações do master pela API do Easypanel:** iniciar, parar, reiniciar, atualizar imagem, atualizar variáveis, adicionar domínio próprio e destruir projeto.
- **Plano do Easypanel:** o **gratuito permite só 3 projetos**, então é preciso um **plano pago** (Hobby ou superior). Ele libera projetos ilimitados e **backups de banco** para S3. Esses backups substituem o `pg_dump` caseiro: o master os configura pela API e acompanha o status.
- **Orquestrador com adaptadores:** o master não depende do Easypanel no código de negócio. Existe uma interface `Orquestrador` com dois adaptadores:
  - **EasypanelOrquestrador**, para produção;
  - **DockerLocalOrquestrador**, para desenvolvimento e testes, via `dockerode`.

  Isso permite trocar de infraestrutura no futuro.
- **Vários servidores desde o desenho:** o master cadastra um ou mais **servidores**, cada um com a URL e o token da API do seu Easypanel, e cada cliente fica vinculado a um servidor. Quando a VPS lotar, basta adicionar outra VPS com Easypanel. Não dependa do modo cluster do Easypanel, que ainda é alfa.
- **Capacidade:** o master mostra, por servidor, a memória, a CPU e o disco usados e quantos clientes ainda cabem.
  - A memória e a CPU de cada silo são limitadas pelo plano, e o Postgres dos silos usa uma configuração enxuta.
  - Meça o consumo real de um silo ocioso e de um silo ativo na fase de produção.
  - **A VPS atual é compartilhada com outros projetos do dono** (cerca de 7,5 GB de RAM e 21 GB de disco livres; CPU já em torno de 54%).
  - Reserve margem para eles e **bloqueie novos provisionamentos** quando o servidor passar de 80% de RAM ou disco.
  - O **disco é o recurso mais crítico**: o histórico de mensagens cresce rápido, por isso a retenção por plano é obrigatória.

---

## 2. Stack (padrão; me consulte se quiser mudar)

- **Monorepo:** pnpm workspaces + Turborepo, TypeScript estrito em tudo.
- **Backend:** Node.js LTS + Fastify, validação com Zod e OpenAPI gerado a partir dos schemas.
- **Banco:** PostgreSQL 17+, ORM/migrations com Drizzle.
- **Filas e jobs:** `pg-boss`, sobre o próprio Postgres, para não precisar de Redis em cada silo.
- **Frontend:** React + Vite + TanStack Router/Query + uma biblioteca de componentes MIT (shadcn/ui + Tailwind), com i18n (pt-BR primeiro, en depois).
- **Email:**
  - `mjml` (MIT) para o HTML responsivo;
  - `liquidjs` (MIT) para a personalização;
  - `nodemailer` (MIT-0) para SMTP;
  - SDKs oficiais (Apache-2.0) para Amazon SES.
- **Infraestrutura:**
  - Docker;
  - **Easypanel** (com o Traefik dele) em produção, controlado pela API;
  - `dockerode` só no adaptador de desenvolvimento;
  - registro privado de imagens (por exemplo GHCR);
  - armazenamento S3-compatível para arquivos e backups.
- **Site de vendas:** Astro (MIT), estático e rápido para SEO. Os planos e preços vêm da API pública do master.
- **Observabilidade:** logs estruturados (pino), endpoint `/health` e `/metrics` (formato Prometheus) em cada engine.
- **IA:**
  - `@anthropic-ai/sdk` (Claude), `openai` (GPT e qualquer API compatível com OpenAI) e `@google/genai` (Gemini). São os SDKs oficiais; confira a licença de cada um no CI.
  - `@modelcontextprotocol/sdk` para o servidor MCP.
- **Envio gerenciado:** SDK v3 da AWS para SES, IAM e SNS (Apache-2.0).

Estrutura sugerida:
```
apps/site          # Site de vendas + checkout (argosmail.com.br)
apps/master        # Painel Master: API + UI + API pública de planos/checkout
apps/engine        # Produto do cliente: API + workers + UI + páginas públicas + MCP
packages/shared    # tipos, schemas Zod, utilitários, contrato da API interna master↔engine
packages/email     # renderização MJML+Liquid, adaptadores de provedores
infra/             # docker-compose de dev, definição do silo, guias do Easypanel
docs/              # PLANO.md, ADRs, runbooks
```

---

## 3. Painel Master (control plane)

Uso exclusivo do dono da plataforma. Login com email, senha e **2FA TOTP obrigatório**. Papéis: `owner`, `financeiro`, `suporte` (somente leitura e impersonação auditada).

### 3.1 Dashboard
- Indicadores principais:
  - **MRR**;
  - clientes ativos, suspensos por falta de pagamento, em cortesia, aguardando pagamento e cancelados;
  - churn do mês;
  - receita prevista dos próximos 30 dias;
  - inadimplência em R$ e em %.
- Saúde geral: quantos silos estão no ar, degradados ou fora do ar, e os alertas abertos.
- Uso agregado: emails enviados no mês, contatos totais, top clientes por volume.

### 3.2 Clientes (tenants)
- **Cadastro:**
  - razão social, CNPJ/CPF, inscrição municipal (opcional) e **endereço completo**, necessário para a NFS-e;
  - contato e email financeiro;
  - plano, subdomínio e domínio próprio opcional.
- **Duas origens, mesmo fluxo:**
  - o cliente **compra sozinho** pelo site de vendas (seção 3.10);
  - ou o **dono cria manualmente** no master, a qualquer momento.
- **Modo de cobrança por cliente** (o padrão é sempre o do plano):
  - **Padrão:** assinatura no Asaas com o preço do plano.
  - **Preço personalizado:** valor próprio para aquele cliente, mantendo os limites do plano.
  - **Desconto:** percentual ou valor fixo, permanente ou por N meses.
  - **Cortesia:** sem cobrança, sem assinatura no Asaas e sem NFS-e. Pode ter data de término; ao vencer, o cliente recebe um aviso e passa para o modo padrão (gera a assinatura) ou é suspenso, conforme a escolha do dono.

  Toda mudança de modo é registrada com autor e motivo. Uma cortesia pode virar paga a qualquer momento.
- **Ciclo de vida:** `aguardando_pagamento → provisionando → ativo → suspenso → cancelado → excluído`. Toda transição fica registrada com autor e motivo.
- Página do cliente:
  - dados cadastrais e plano;
  - status da assinatura e faturas (vindas do Asaas);
  - saúde do silo e uso do mês;
  - histórico de eventos e notas internas.
- Ações:
  - provisionar e reprovisionar;
  - suspender e reativar;
  - mudar de plano;
  - forçar backup;
  - atualizar a versão do engine;
  - **"entrar como suporte"**.

### 3.3 Provisionamento automático
- **Quando começa:** quando o primeiro pagamento é confirmado. Na criação manual com cortesia, começa na hora. O master:
  1. escolhe o **servidor** com capacidade disponível;
  2. gera os segredos (chave de criptografia do silo, segredo da API interna, senha do Postgres);
  3. cria os recursos AWS do cliente (seção 3.8);
  4. pelo **Orquestrador** (Easypanel em produção): cria o projeto `t-<slug>`, o Postgres (com backup agendado para o S3), o engine (imagem, variáveis de ambiente, limites de CPU e memória do plano) e o domínio `<slug>.argosmail.com.br`;
  5. espera o `/internal/health` responder, roda o bootstrap e cria o usuário **owner** do cliente;
  6. envia o email de boas-vindas com o link de acesso;
  7. registra cada passo.
- **Idempotência:** se falhar no meio, reexecutar continua do passo que falhou. Um painel mostra o progresso e o erro de cada passo.
- **Desprovisionamento** (só por ação manual do dono):
  1. faz o backup final e o envia para o S3;
  2. remove os recursos AWS;
  3. destrói o projeto no Easypanel;
  4. guarda o backup pelo período de retenção.

### 3.4 Monitoramento
- **Coleta ativa:** a cada 60 s o master chama `/internal/health` de cada engine, que responde:
  - status, versão e latência;
  - profundidade das filas;
  - jobs com erro;
  - uso de disco do banco.
- **Heartbeat passivo:** o engine também envia heartbeat. A ausência dele por 3 minutos gera um alerta.
- **Métricas de uso diárias, por cliente:**
  - emails enviados;
  - contatos;
  - taxa de bounce e taxa de reclamação de spam;
  - workspaces e membros.
- **Alertas** no painel e por email:
  - silo fora do ar;
  - fila parada;
  - **bounce > 5% ou reclamação > 0,1%** (risco de reputação);
  - uso acima de 80% e de 100% do plano;
  - fila de webhooks do Asaas pausada.

### 3.5 Suporte
- **Impersonação:** o master gera um token de uso único com validade de 15 minutos e abre o console do cliente como usuário de suporte.
  - Fica registrado no audit log do cliente **e** no do master.
  - O cliente pode ver nos logs dele que o suporte acessou.
- Comunicados: um aviso exibido no console de todos os clientes ou de clientes selecionados (manutenção, novidades).

### 3.6 Planos (CRUD completo no master)
- **Gestão:** o dono **cria, edita, duplica, arquiva e reordena** planos quando quiser. Nada de plano fica fixo no código; a semente inicial abaixo é só o ponto de partida.
- **Campos de cada plano:**
  - nome, descrição e lista de benefícios (para o site);
  - preço mensal e anual;
  - **visibilidade:** público (aparece no site) ou privado (só o dono atribui);
  - destaque "mais popular";
  - dias de teste (padrão 0).
- **Limites:**
  - contatos;
  - emails por mês;
  - workspaces;
  - membros;
  - automações ativas;
  - domínios de envio;
  - endpoints de webhook;
  - **retenção do histórico de mensagens** (em dias; também controla o uso de disco);
  - armazenamento de arquivos;
  - **CPU e memória do silo**.
- **Recursos liberados:** teste A/B, domínio próprio no console, marca própria, suporte prioritário, e o **selo "Enviado com Argos Mail"** no rodapé dos emails (ligado ou desligado por plano).

  **MCP e assistente de IA com a chave do próprio cliente valem em todos os planos.** A plataforma não vende créditos de IA.
- **Excedente:** valor por mil emails e por mil contatos acima do limite. Pode ser desligado; nesse caso vale o limite rígido.
- **Editar o preço não altera quem já assina.** Cada alteração cria uma nova **versão de preço**. Os assinantes atuais continuam na versão deles, a menos que o dono escolha **"migrar assinantes"**: o sistema avisa os clientes por email com antecedência configurável (padrão 30 dias) e então atualiza o valor das assinaturas no Asaas. Mudanças de limites valem para todos na hora.
- **Aplicação dos limites:** são **enviados ao engine** pela API interna, e o engine os aplica:
  - **limite suave:** avisa a 80% e a 100%;
  - **limite rígido:** bloqueia a criação de contatos ou o envio de campanhas, se o excedente estiver desligado.

**Semente inicial: 3 planos, todos editáveis.** A semente foi calculada com custo de envio de **US$ 0,20 por mil emails** e dólar de referência a **R$ 5,80**, ou seja, cerca de **R$ 1,16 por mil emails**. Ela foi comparada com Resend e Brevo (dezembro/2026).

| | **Essencial** | **Profissional** ⭐ | **Agência** |
|---|---|---|---|
| Mensal | R$ 147 | R$ 397 | R$ 897 |
| Anual (15% off) | R$ 1.497 | R$ 4.047 | R$ 9.147 |
| Contatos | 3.000 | 15.000 | 50.000 |
| Emails/mês | 30.000 | 150.000 | 400.000 |
| Workspaces | 1 | 3 | 10 |
| Membros | 2 | 10 | ilimitados |
| Domínios de envio | 1 | 5 | 20 |
| Automações ativas | 3 | ilimitadas | ilimitadas |
| Teste A/B | — | ✓ | ✓ |
| Webhooks | 1 | 5 | 20 |
| Histórico de mensagens | 30 dias | 90 dias | 365 dias |
| Arquivos | 1 GB | 5 GB | 20 GB |
| IA (MCP + chave própria) | ✓ | ✓ | ✓ |
| Selo "Enviado com Argos Mail" | sim | não | não |
| Domínio próprio no console | — | ✓ | ✓ |
| Marca própria (white-label) | — | — | ✓ |
| Suporte | email | email + chat | prioritário (WhatsApp) |
| Excedente | R$ 3,00 por mil emails · R$ 20 por mil contatos | (igual) | (igual) |

- **Custo de envio no master:** o master guarda o **custo por mil emails em US$** (padrão 0,20) e a **cotação de referência** (padrão 5,80), ambos editáveis. Com eles, mostra o custo estimado e a **margem estimada por cliente e por plano** (preço − custo de envio − infraestrutura − taxas do Asaas − impostos, com percentuais configuráveis).
- **Alerta de margem:** quando um cliente der margem negativa, o master avisa.

### 3.6.1 Troca de plano com pró-rata
- **Fórmula:** `diferença × dias restantes do ciclo ÷ dias do ciclo`, arredondada em centavos. Vale para ciclos mensais e anuais e para trocas entre mensal e anual.
- **Upgrade:**
  - os novos limites são liberados **na hora**;
  - é gerada uma **cobrança avulsa** do valor proporcional (com NFS-e), vencendo em 3 dias;
  - a assinatura passa a ter o novo valor a partir do próximo ciclo.
- **Downgrade:**
  - antes, o sistema verifica se o uso atual cabe no plano novo. Se não couber, mostra o que reduzir (contatos, workspaces, membros);
  - o crédito proporcional é **abatido da próxima fatura**;
  - os limites menores valem a partir da troca.
- **Simulação:** o cliente vê no console uma simulação antes de confirmar ("você pagará R$ X hoje" ou "R$ Y de crédito na próxima fatura"). O dono também pode trocar o plano de um cliente pelo master, com a mesma simulação.
- **Testes:** cobertura com casos de borda (último dia do ciclo, troca no mesmo dia, desconto ativo, preço personalizado, cliente em cortesia).

### 3.7 Atualizações e backups
- **Versões:** registro das versões do engine, com rollout por cliente ou em ondas e rollback.
- **Backups:** backup diário do banco de cada silo para o S3 pelo **recurso nativo do Easypanel**, configurado pelo master via API no provisionamento. Inclui retenção configurável, status de cada backup no painel com alerta se falhar e teste de restauração documentado em runbook. O banco do master também tem backup.

### 3.8 Envio gerenciado (Amazon SES da plataforma)
- **Configuração global:** o master guarda as credenciais da conta AWS da plataforma (região, acesso de produção ao SES liberado, cotas).
- **Recursos por cliente:** no provisionamento, o master cria na AWS:
  - um **configuration set** e um **tenant do SES**, para que cada cliente tenha sua própria reputação e lista de supressão e o bounce de um não afete os outros;
  - quando o cliente cadastra um domínio (seção 5.6), a **identidade de domínio** dele no SES é **associada ao tenant do SES daquele cliente**. O SES recusa qualquer envio cujo tenant não esteja associado à identidade e ao configuration set usados. Isso é uma **garantia da própria AWS**, além da validação no código: o cliente A nunca consegue enviar como o domínio do cliente B, nem por bug. Todo envio informa o `TenantName` e o configuration set do cliente;
  - um **tópico SNS** de eventos, cuja assinatura HTTPS aponta direto para o engine do cliente;
  - uma **credencial IAM própria do silo**, que só pode enviar pelas identidades e pelo configuration set daquele cliente.

  Confirme na documentação atual da AWS os nomes e limites desses recursos antes de implementar.
- **No painel do master:**
  - volume por cliente;
  - cota usada da conta AWS;
  - reputação (bounce e reclamação) por tenant do SES;
  - botão para pausar o envio de um cliente;
  - custo estimado do SES por cliente (custo por mil emails em US$ × cotação de referência, ambos editáveis; seção 3.6).
- **Emails da própria plataforma:** códigos de login, convites, faturas e alertas saem por `mail.argosmail.com.br`, com configuration set próprio, separado dos clientes.
- **Provedor único:** o **Amazon SES da plataforma** é o único provedor de envio. Os clientes não configuram SMTP nem provedor próprio.

### 3.9 IA no master
- **Catálogo de modelos:**
  - provedores habilitados (Anthropic, OpenAI, Google e compatíveis com OpenAI);
  - modelo sugerido por provedor; o cliente pode escolher outro, já que a chave é dele.

  A lista de modelos é obtida pela API de modelos de cada provedor; nada fica fixo no código.
- **IA sempre por conta do cliente:** o assistente usa a **chave de API do próprio cliente** (BYOK) e o MCP usa a assinatura de IA que o cliente já tem (claude.ai, ChatGPT etc.). A plataforma **não paga nem revende** IA.
- **Uso por cliente:** chamadas ao MCP e conversas do assistente, para acompanhamento e detecção de abuso. Não há cobrança de IA.
- **Controles:**
  - **chave geral** para desligar a IA da plataforma inteira ou de um cliente;
  - alertas de consumo anormal.

### 3.10 Site de vendas e checkout (`argosmail.com.br`)
- **Páginas:**
  - página inicial;
  - recursos;
  - **planos e preços**, gerada a partir dos planos **públicos** e ativos do master, com alternância mensal/anual;
  - FAQ;
  - termos de uso, política de privacidade e DPA (LGPD);
  - contato.

  Todas com SEO básico (metadados, sitemap, Open Graph).
- **Checkout próprio**, sem pedir dados de cartão no nosso site:
  1. **Escolha do plano** e do ciclo.
  2. **Dados da empresa:**
     - CNPJ/CPF com validação de dígitos;
     - preenchimento automático do endereço pelo CEP;
     - email do responsável;
     - **escolha do subdomínio**, com checagem de disponibilidade em tempo real e de slugs reservados.
  3. **Criação no master:** o master cria o tenant `aguardando_pagamento`, o cliente no Asaas e a assinatura com `billingType: UNDEFINED`.
  4. **Pagamento:** o comprador é levado à **página de pagamento do próprio Asaas** (o link da fatura que o Asaas devolve na primeira cobrança; confirme o nome do campo na documentação) para pagar com PIX, boleto ou cartão. Isso deixa os dados de cartão fora do nosso sistema e dispensa certificação PCI.
  5. **Provisionamento:** com `PAYMENT_CONFIRMED` ou `PAYMENT_RECEIVED`, o silo é provisionado automaticamente. Uma página de "estamos preparando sua conta" acompanha o progresso e redireciona quando fica pronto. Com PIX, leva poucos minutos.
- **Abandono:** um carrinho abandonado (tenant `aguardando_pagamento` sem pagamento) recebe lembrete por email em 1 h e 24 h e é limpo depois de 7 dias.
- **Proteção:** captcha (Cloudflare Turnstile) e rate limit no checkout.
- **API pública do master:** endpoints limitados para o site (`GET /public/plans`, `GET /public/slug-availability`, `POST /public/checkout`), sem expor nada interno.

---

## 4. Integração Asaas (financeiro)

Fatos confirmados na documentação oficial (docs.asaas.com). Consulte a documentação de novo para qualquer detalhe que não esteja aqui.

### 4.1 Conexão
- **Base URL:**
  - sandbox: `https://api-sandbox.asaas.com/v3`;
  - produção: `https://api.asaas.com/v3`.
- **Chave de API:** vai no header `access_token`. As chaves de sandbox e de produção são diferentes: as de produção começam com `$aact_prod_` e as de sandbox com `$aact_hmlg_`.
- **Header `User-Agent`:** envie sempre, por exemplo `ArgosMail/1.0`. Ele é obrigatório para contas criadas a partir de 13/06/2024.
- **Segredos:** a chave fica **criptografada** no banco do master e nunca vai para logs.

### 4.2 Recursos usados
| Ação | Endpoint |
|---|---|
| Criar cliente | `POST /v3/customers` (obrigatórios: `name`, `cpfCnpj`). A API aceita duplicados, então **procure antes** pelo CPF/CNPJ ou pelo `externalReference` |
| Criar assinatura | `POST /v3/subscriptions`. Obrigatórios: `customer`, `billingType` (`UNDEFINED`, `BOLETO`, `CREDIT_CARD`, `PIX`), `value`, `nextDueDate`, `cycle` (`MONTHLY`, `YEARLY` etc.). Use `externalReference` = id do tenant |
| Cobrança avulsa (pró-rata de upgrade, excedente) | `POST /v3/payments` (obrigatórios: `customer`, `billingType`, `value`, `dueDate`) |
| Alterar assinatura (troca de plano, novo preço, desconto) | `PUT /v3/subscriptions/{id}`. Confira na documentação como alterar também as cobranças já geradas e ainda pendentes |
| Faturas da assinatura | `GET /v3/subscriptions/{id}/payments` |
| QR Code PIX | `GET /v3/payments/{id}/pixQrCode`, que retorna a imagem em base64 e o copia-e-cola |
| Pausar assinatura | `PUT /v3/subscriptions/{id}` com `status: INACTIVE` |
| Cancelar assinatura | `DELETE /v3/subscriptions/{id}`. Remove as cobranças pendentes e vencidas e mantém as pagas |
| NFS-e automática das assinaturas | `POST /v3/subscriptions/{id}/invoiceSettings` (e `PUT` para alterar); notas da assinatura em `GET /v3/subscriptions/{id}/invoices`; serviços municipais em `GET /v3/fiscalInfo/services` |
| NFS-e de cobranças avulsas | Endpoints de notas fiscais (agendar e emitir nota de uma cobrança). Confirme os caminhos exatos na documentação |
| Configurar webhook | `POST /v3/webhooks` (até 10 por conta), com `url`, `authToken`, `events`, `sendType`. O `authToken` só aparece na resposta de criação |

### 4.3 Webhooks: recepção segura
- **Endpoint:** `POST /webhooks/asaas` no master.
- **Autenticação:** valide o header `asaas-access-token` contra o token configurado (32 a 255 caracteres, sem espaços, diferente da chave de API).
- **Entrega "at least once":** persista o evento pelo `id` de topo com **unique constraint** para garantir idempotência, responda **HTTP 200 imediatamente** e processe numa fila.
- **Fila pausada:** depois de 15 falhas consecutivas, o Asaas pode pausar a fila (os eventos ficam guardados por 14 dias). Monitore isso e gere alerta. Tenha também um **job de reconciliação diário** que consulta as cobranças na API e corrige divergências.
- **Eventos que mudam o estado do tenant:**
  - `PAYMENT_CONFIRMED` e `PAYMENT_RECEIVED`: provisiona (primeiro pagamento) ou **reativa na hora**;
  - `PAYMENT_OVERDUE`: **suspende** (seção 4.4);
  - `PAYMENT_REFUNDED` e `PAYMENT_CHARGEBACK_REQUESTED`: alerta e análise manual;
  - `PAYMENT_DELETED`;
  - `SUBSCRIPTION_INACTIVATED` e `SUBSCRIPTION_DELETED`: cancelamento;
  - `INVOICE_AUTHORIZED` e `INVOICE_ERROR`, se houver NFS-e.

  Os eventos de cobrança de assinatura trazem o campo `subscription`.

### 4.4 Régua de cobrança: venceu, suspende; pagou, volta
**Regra do dono:** depois do vencimento, o cliente fica **suspenso até pagar**. Não há cancelamento automático por atraso.

| Momento | Ação |
|---|---|
| D-3 e D0 | Email lembrando o vencimento, com o link de pagamento (PIX, boleto ou cartão) |
| `PAYMENT_OVERDUE` (dia seguinte ao vencimento) | **Suspensão imediata** (ver abaixo) e email avisando, com o link para pagar |
| Enquanto estiver suspenso | Lembrete semanal por email |
| `PAYMENT_CONFIRMED` ou `PAYMENT_RECEIVED` | **Reativação automática na hora**, com email de confirmação |

O que a **suspensão** faz:
- **Console:** abre direto numa **tela de bloqueio** com o valor em aberto, o QR Code PIX, o boleto e o link da fatura. O resto do console fica inacessível. O owner ainda consegue exportar seus dados (LGPD).
- **Envios:** **todos param** (campanhas, automações e transacional). As campanhas agendadas ficam pausadas e as automações seguram as jornadas onde estão. Nada se perde; tudo retoma ao reativar.
- **Chamadas da API:** respondem `402 Payment Required` com uma mensagem clara.
- **Alerta ao cliente:** suspender o transacional pode quebrar o sistema dele (recuperação de senha, por exemplo). Avise isso de forma destacada nos emails de vencimento.
- **Exceções por cliente:** o dono pode, no master, **conceder prazo extra** a um cliente específico, informando até quando, ou suspender e reativar manualmente.
- **Economia de recursos** (configurável): depois de N dias suspenso (padrão 30), o master **para o engine** do silo pelo Easypanel, mantendo o banco e os backups. Ao pagar, sobe de novo automaticamente. A exclusão de um silo **nunca é automática**: só o dono exclui, pelo master.

### 4.5 Excedentes e troca de plano
- **Excedente:** no fechamento do mês, o master soma o uso que veio dos engines e gera uma cobrança avulsa pelo excedente, com NFS-e, se o plano cobrar.
- **Troca de plano:** com **pró-rata**, conforme a seção 3.6.1.

### 4.6 NFS-e pelo Asaas (obrigatória)
- **Configuração fiscal no master:**
  - código de serviço municipal (consultado em `GET /v3/fiscalInfo/services`);
  - alíquota de ISS;
  - descrição padrão do serviço;
  - observações.
- **Assinaturas:** o master configura a **emissão automática** em cada assinatura (`invoiceSettings`), emitindo **na confirmação do pagamento**.
- **Cobranças avulsas** (pró-rata, excedente): o master agenda ou emite a nota de cada uma.
- **Retorno:** os eventos `INVOICE_AUTHORIZED` e `INVOICE_ERROR` atualizam o status. Nota com erro gera alerta no master com o motivo.
- **Clientes:** baixam o PDF e o XML das notas no console. **Cortesias não geram nota.**
- **Dados exigidos:** o checkout e o cadastro manual exigem o que a NFS-e pede (endereço completo e CNPJ/CPF válidos).

---

## 5. Engine (o produto que o cliente usa)

Cada silo roda um engine. Funcionalidades descritas **por comportamento**. O desenho das telas, das rotas e do modelo de dados é seu.

### 5.1 Acesso e organização
- **Workspaces:** um silo tem 1 ou mais workspaces, até o limite do plano. Contatos, listas, templates e integrações pertencem ao workspace.
- **Login:** email + senha **ou** código mágico por email, com **2FA TOTP** e 10 códigos de recuperação. O owner pode tornar o 2FA obrigatório.
- **Membros e papéis:** papéis `owner` e `membro`, com **permissões granulares** de leitura e escrita por recurso (contatos, listas, templates, campanhas, automações, transacional, webhooks, analytics, configurações).
- **Chaves de API** por workspace, com escopo de permissões, data do último uso e revogação.
- **Audit log** de ações administrativas: quem, o quê, quando, IP e se foi permitido. Só aceita inclusão, é exportável e tem retenção configurável.
- **Marca:** o produto é vendido como Argos Mail. Ofereça **marca própria por tenant** (nome, logo e cores no console e nas páginas públicas) como recurso de plano.

### 5.2 Contatos
- **Identificação:** o contato é identificado pelo **email**, normalizado em minúsculas. Também tem `external_id`, nome, telefone, endereço, idioma, fuso horário e **campos personalizados** (texto, número, data, JSON).
- **Importação CSV** com mapeamento de colunas, prévia, validação e relatório de erros. Também importação em lote pela API.
- **Linha do tempo do contato:** inscrições, emails recebidos, aberturas, cliques, bounces, eventos personalizados e entradas em automações.
- **Consentimento de rastreamento:** o contato pode aceitar ou recusar o rastreamento de abertura e o de clique **separadamente**. A escolha fica registrada com data e origem.
- **LGPD:**
  - exportação dos dados de um contato;
  - exclusão completa.
  - Ao excluir, guarde **apenas um hash com chave** do email para lembrar descadastros, bounces e reclamações, e assim impedir que uma reimportação o reative sem querer.

### 5.3 Listas e inscrição
- **Tipos de lista:** pública ou privada, com **double opt-in** opcional.
- **Status da inscrição:** `ativo`, `pendente`, `descadastrado`, `bounce`, `reclamou`.
- **Formulário de inscrição público:** snippet HTML e endpoint público, protegido por captcha (Cloudflare Turnstile, opcional) e rate limit.
- **Regra de ouro:** nada reinscreve automaticamente um contato que se descadastrou. Reinscrever exige uma ação explícita, que fica auditada.
- **Central de preferências** (página pública por contato, com link assinado):
  - ver e gerenciar as inscrições nas listas públicas;
  - escolher o consentimento de rastreamento;
  - descadastro com confirmação por clique, para que scanners de segurança de email não descadastrem ninguém;
  - desfazer um descadastro feito por engano.
  - Inclua também `List-Unsubscribe` e `List-Unsubscribe-Post` (one-click, RFC 8058) nos emails de campanha.

### 5.4 Segmentos
- **Construtor visual de condições**, em árvore com E/OU, sobre:
  - campos do contato (inclusive os personalizados, com operadores como "não nos últimos X dias");
  - participação em listas;
  - atividade de email: abriu ou clicou, inclusive numa campanha específica ou num link específico;
  - eventos personalizados e metas, com negação ("não comprou nos últimos 30 dias");
  - propriedades do evento.
- O resultado é calculado em segundo plano, com contagem ao vivo enquanto se edita e recálculo automático quando os contatos mudam (e diariamente para as condições relativas a datas).

### 5.5 Templates e editor
- **Editor visual de arrastar e soltar**, de construção própria (dnd-kit, MIT):
  - o documento é uma árvore JSON de blocos (seção, colunas, texto, imagem, botão, divisor, espaçador, social, HTML) **compilada para MJML** e depois para HTML;
  - prévia em tempo real em desktop e mobile;
  - modo de código MJML para usuários avançados.
- **Personalização com Liquid:** variáveis do contato, do workspace e da mensagem.
  - A saída é **escapada para HTML por padrão**, com um filtro explícito para HTML cru.
  - Se o Liquid gerar erro, o email **não é enviado** e o erro aparece na prévia e no envio de teste.
- **Versões:** cada salvamento gera uma versão. A mensagem registra qual versão foi enviada.
- **Organização:** categorias (marketing, transacional, sistema), busca por nome e envio de teste.
- **Conteúdo:** versão em texto puro gerada automaticamente (ou editável) e preheader.

### 5.6 Configuração de email: simples para quem não é técnico
O cliente típico não sabe o que é SMTP. A configuração precisa caber em **3 passos guiados**, com linguagem leiga e status visual (verde, amarelo, vermelho).

**Envio Argos (único modo).** Usa o Amazon SES da plataforma (seção 3.8). O cliente não cria conta em lugar nenhum e nunca vê SMTP, chaves ou configurações técnicas.
**Princípio: cada cliente envia com o próprio email.** Um cliente com `contato@vanessazuhl.com.br` dispara campanhas e transacionais **com esse endereço no "De"**, com o nome que ele escolher ("Vanessa Zuhl"), e as **respostas chegam na caixa de entrada que ele já usa**. O Argos Mail nunca mexe no recebimento de email do cliente.

1. **"Qual é o seu domínio?"** O cliente digita, por exemplo, `vanessazuhl.com.br`. O sistema então:
   - cria a identidade de domínio no SES com **Easy DKIM** e a associa ao tenant do SES do cliente;
   - **lê o DNS atual do domínio** (NS, MX, SPF, DMARC) e mostra **quem gerencia o DNS**, a partir dos servidores NS (por exemplo "seu DNS está na Cloudflare", "no Registro.br" ou "com o provedor fenixcriacoes.com.br; envie as instruções para eles");
   - **recusa domínios de email gratuito** (gmail.com, hotmail.com, outlook.com, yahoo.com, uol.com.br, bol.com.br, terra.com.br e similares), explicando que eles não permitem envio por terceiros e que é preciso um domínio próprio;
   - **recusa um domínio que já pertence a outro cliente** da plataforma. O master mantém um registro global de domínios, e disputas de propriedade são resolvidas pelo suporte, que exige nova verificação de DNS.
2. **"Adicione estes registros no seu DNS":**
   - **3 CNAMEs de DKIM** (`<token>._domainkey.<domínio>` → `<token>.dkim.amazonses.com`);
   - **MAIL FROM personalizado num subdomínio** (padrão `envio.<domínio>`): um MX para o endpoint de feedback do SES da região e um TXT SPF `v=spf1 include:amazonses.com ~all`. Por ser um subdomínio, **não altera o MX nem o SPF do domínio principal**, então o email que o cliente já usa continua funcionando igual;
   - **DMARC:** se o domínio **já tiver** um registro `_dmarc`, ele é mantido (nunca crie um segundo). Se não tiver, sugira `v=DMARC1; p=none; rua=...`;
   - **Atenção:** confirme na documentação atual do SES os valores exatos dos registros para a região usada. Todos aparecem com botão de copiar;
   - há **instruções específicas** para Registro.br, Cloudflare, GoDaddy, Hostinger, HostGator, Locaweb e KingHost, com passo a passo e prints;
   - opção **"Configurar automaticamente"** via token de API da Cloudflare, quando o DNS estiver lá;
   - botão **"Enviar instruções para meu técnico"**, que manda os registros por email.
3. **Verificação automática:** o sistema verifica sozinho a cada poucos minutos e avisa por email quando tudo ficar verde. Em seguida:
   - o cliente cadastra os **remetentes**: qualquer endereço do domínio verificado (`contato@`, `newsletter@`, `nfe@`), com nome de exibição e **Responder para** (padrão: o próprio remetente). Não é preciso verificar endereço por endereço;
   - faz um **envio de teste**.

   **Antes da verificação**, nenhum email sai em nome do domínio. O cliente pode montar listas, templates e campanhas, mas o botão de enviar explica o que falta.

**Garantias do remetente:**
- O "De" de cada email precisa ser de um domínio **verificado e pertencente àquele cliente**. Isso é checado no engine (validação), na credencial IAM do silo (permissão) e no tenant do SES (associação).
- O DKIM é assinado com o domínio do cliente (`d=<domínio do cliente>`), o que garante **alinhamento DMARC** e cumpre as exigências do Gmail e do Yahoo para envio em massa.
- **Vários domínios por cliente**, até o limite do plano. Cada workspace escolhe seus remetentes padrão.

Para domínios novos, aplique um **aquecimento automático**: a taxa de envio sobe gradualmente nas primeiras semanas, com um aviso explicando o motivo.

**Regras do envio:**
- **Fila e chaves:** marketing e transacional saem pelo mesmo SES, mas em **filas e prioridades separadas**. O transacional nunca espera uma campanha grande terminar.
- **Adaptador de envio:** o código usa uma interface de "adaptador de envio", com o SES como única implementação. Isso deixa o caminho aberto para outros provedores no futuro (backlog), sem refatoração.
- **Credencial IAM do silo** (seção 3.8): entra como variável de ambiente no provisionamento e nunca é exibida ao cliente.
- **Retorno do SES:** eventos via SNS direto no engine do cliente, com a **assinatura da mensagem SNS validada**, para entrega, bounce (hard/soft), reclamação e rejeição.
  - Hard bounce e reclamação marcam o contato e **suprimem** envios futuros.
  - Rejeição permanente (caixa inexistente) não é reenviada.
- **Throttling:** respeitar a cota de envio da conta SES, dividida de forma justa entre os clientes, mais a taxa por cliente definida pelo master. Circuit breaker quando o SES falha.
- **Painel "Saúde do envio":** status do DNS, reputação (bounce e reclamação), conformidade com as exigências do Gmail e do Yahoo e recomendações em linguagem simples.

### 5.7 Email transacional (API)
- **Envio:** `POST /v1/transactional/send` envia uma notificação transacional configurada (template + remetente + configurações) para um contato, com variáveis, anexos e opções de rastreamento.
  - O contato é criado ou atualizado automaticamente.
  - Aceita cc, bcc, reply-to e metadados livres.
  - **Anexos inline**, com `content_id`, para imagens como QR codes.
- **Idempotência por `external_id`:** duas chamadas simultâneas com o mesmo id resultam em **um** envio, e ambas recebem o mesmo id de mensagem.
- **Erros claros:** 400 quando não há provedor configurado e 5xx apenas para falhas que vale a pena tentar de novo.
- **Opcional (fase posterior):** **ponte SMTP**, um servidor SMTP autenticado por chave de API para sistemas legados enviarem pelo Argos Mail.

### 5.8 Campanhas (broadcasts)
- **Configuração:** audiência (listas + filtro de segmento), remetente, template, parâmetros UTM e agendamento com fuso horário.
- **Teste A/B:** variações de assunto e/ou conteúdo. Envia para uma amostra, espera X horas e escolhe a vencedora (automática por abertura ou clique, ou manual) para o restante.
- **Estados:** rascunho, agendada, enviando, pausada, concluída, cancelada, falhou. É possível **pausar, retomar e cancelar no meio do envio**.
- **Destinatários que falharam:** ficam guardados por 7 dias, com botão de **reenviar** para eles.
- **Relatório:**
  - funil enviado → entregue → aberto → clicado, mais bounces, reclamações e descadastros;
  - lista de quem chegou a cada etapa;
  - **cliques por link**, com totais e únicos.
- **Envio sem rastreamento:** a campanha pode sair sem rastreamento, mantendo os UTM.
- **Fila de envio durável**, com retentativa e backoff. O contador "enviado" conta apenas o que o provedor **aceitou**.

### 5.9 Rastreamento
- **Abertura e clique:**
  - abertura por pixel (GIF transparente válido);
  - clique por redirecionamento assinado.
  - Configuração por workspace: abertura e clique ligados separadamente, e o que fazer com contatos sem consentimento registrado (rastrear ou não).
- **Links que não são rastreados:** os da central de preferências e da versão web não passam pelo rastreamento de clique.
- **Domínio de rastreamento personalizado** por workspace (CNAME).

### 5.10 Eventos personalizados e metas
- **Envio de eventos:** API para enviar eventos do sistema do cliente (por exemplo "pedido_criado" com propriedades e valor), em lote de até N por requisição, criando o contato se não existir.
- **Uso:** os eventos aparecem na linha do tempo e são usados em segmentos e automações (carrinho abandonado, recompra, reativação).

### 5.11 Automações
- **Construtor visual em canvas:** a automação é um grafo com **um gatilho na raiz**.
- **Gatilhos:**
  - entrou numa lista ou num segmento;
  - evento personalizado;
  - abriu ou clicou;
  - campo do contato mudou;
  - data (aniversário, por exemplo).
  - Todos com **condições de entrada** do mesmo construtor dos segmentos.
- **Passos:**
  - espera (minutos, horas, dias);
  - enviar email;
  - ramificação por condição;
  - filtro;
  - adicionar a uma lista ou remover dela (respeitando quem se descadastrou);
  - teste A/B com pesos;
  - **chamar webhook** externo (com retentativas e segredo);
  - ramificação pelo status do contato numa lista.
- **Inscrição na automação:** "uma vez" ou "toda vez" que o gatilho dispara, com opção de **sair ao responder** (ingestão de respostas pelo provedor, numa fase posterior).
- **Estados:** rascunho, ativa, pausada. Pausar mantém as jornadas onde estão.
- **Jornada por contato:** status (ativa, concluída, saiu, falhou), passo atual e histórico por passo.
- **Estatísticas por passo:** visitas, concluídos, erros, emails pulados com motivo e caminho de cada ramificação.

### 5.12 Webhooks de saída
- **Assinaturas de webhook:** o cliente cadastra URLs para receber eventos (contato criado ou atualizado, inscrição, descadastro, email entregue, aberto, clicado, bounce etc.), com filtro por lista ou segmento.
- **Assinatura e segredo:** payload assinado com HMAC. O segredo só é mostrado na criação e na rotação.
- **Entrega:** retentativas com backoff, histórico de entregas e botão de teste.
- **Desativação automática** depois de falhas sustentadas, com o motivo registrado. Resposta 410 desativa na hora.
- **Execução distribuída:** cada entrega é "reivindicada" por um único worker, sem duplicar.

### 5.13 Arquivos, retenção e logs
- **Gerenciador de arquivos:** bucket S3-compatível do silo (ou um bucket da plataforma com prefixo por tenant). Upload direto do navegador por **URL pré-assinada**, para as credenciais nunca saírem do servidor. CDN opcional.
- **Retenção de dados por workspace:** apagar automaticamente contatos inativos, histórico de mensagens, linha do tempo, eventos e histórico de automações depois de X dias.
- **Logs:** histórico de mensagens filtrável (status, provedor, erro, metadados) e log de webhooks recebidos dos provedores.

### 5.14 Console do cliente
- **Interface:** responsiva, em pt-BR (i18n preparado para outros idiomas), com visão móvel ao menos em modo leitura.
- **Dashboard do workspace:** envios, entregas, aberturas, cliques, bounces, crescimento de contatos, campanhas recentes e alertas de reputação.
- **Página de plano e uso:** consumo atual contra os limites, faturas e link de pagamento (os dados vêm do master pela API interna; o cliente não fala com o Asaas diretamente).

### 5.15 IA: Claude, GPT, Gemini e outras operando a conta do cliente
São duas portas de entrada sobre **uma única camada de ferramentas**. Cada ferramenta é definida uma vez, com schema Zod, permissão exigida e nível de risco, e é usada pelo MCP e pelo assistente embutido. Ela chama a mesma camada de serviços da API REST, então as permissões e o audit log valem igualmente.

**Níveis de risco das ferramentas:**
- **Leitura:** consultar contatos, relatórios, campanhas.
- **Escrita reversível:** criar rascunhos de template, de campanha, de segmento e de automação; editar contatos.
- **Ação sensível:** enviar ou agendar campanha, enviar transacional, ativar automação, excluir dados, importar em massa.
  - Exige **confirmação explícita em duas etapas**: a ferramenta `preparar_*` devolve um resumo ("vai enviar para 12.430 contatos da lista X às 10h") e um token de confirmação de uso único e curta validade; só a ferramenta `confirmar_*` executa.
  - No assistente embutido, a confirmação aparece como um cartão com botão **Confirmar**, clicado pelo usuário humano.

**A) Servidor MCP (para o cliente usar a IA que já assina)**
- **Endpoint:** `https://<cliente>.argosmail.../mcp`, com transporte **Streamable HTTP** conforme a especificação MCP atual (consulte modelcontextprotocol.io antes de implementar).
- **Autenticação:**
  - **OAuth 2.1**, conforme a especificação de autorização do MCP, para os conectores personalizados do **claude.ai** e do **ChatGPT**: o usuário clica em "conectar", faz login no Argos Mail e escolhe o workspace e as permissões;
  - **chave de API** como Bearer token para **Claude Code, Cursor, n8n** e scripts.
- **Escopo:** a IA recebe exatamente as permissões do usuário ou da chave, nunca mais que isso.
- **Ferramentas** com descrições claras em português e inglês, e **anotações MCP** (`readOnlyHint`, `destructiveHint`, `idempotentHint`) coerentes com o nível de risco.
- **Cobertura:**
  - resumo do workspace;
  - contatos (buscar, criar, atualizar, excluir), listas e inscrições;
  - segmentos (criar a partir de condições, contar);
  - templates (criar e editar, renderizar prévia com dados de teste);
  - campanhas (rascunho, agendar com confirmação, resultados);
  - envio transacional (com confirmação);
  - automações (rascunho, ativar com confirmação, estatísticas por passo);
  - relatórios;
  - diagnóstico de entregabilidade.
- **Controle:** rate limit por chave, limite por plano e registro no audit log como "via MCP (nome do cliente MCP)".
- **Página "Conectar sua IA"** no console, com passo a passo e a URL para copiar, para claude.ai, ChatGPT, Claude Code e Cursor.

**B) Assistente embutido ("Argos IA") no console**
- **Interface:** painel de chat disponível em todas as telas, com o contexto da tela atual (por exemplo, o template aberto).
- **Provedores** por adaptador comum:
  - **Anthropic (Claude)**;
  - **OpenAI (GPT)**;
  - **Google (Gemini)**;
  - qualquer **API compatível com OpenAI** (OpenRouter, Groq, DeepSeek, Azure OpenAI, Ollama local), via URL base configurável.
- **Formas de uso** (o plano define qual vale):
  - **apenas a chave própria do cliente** (BYOK), guardada criptografada com a chave do silo. O custo é cobrado pelo provedor de IA direto ao cliente;
  - sem chave cadastrada, o painel mostra **"Conecte sua IA"**, com o passo a passo para obter a chave de cada provedor, e a alternativa de usar o MCP com a assinatura de IA que o cliente já tem.
- **O que o assistente faz:**
  - gera um template a partir de uma descrição. A saída é a árvore JSON do editor, **validada pelo schema**, e abre no editor para ajuste;
  - escreve e revisa textos;
  - sugere variações de assunto para teste A/B;
  - traduz;
  - cria segmentos a partir de linguagem natural ("clientes que compraram há mais de 60 dias e não abriram nada no último mês");
  - monta rascunhos de automação ("sequência de boas-vindas em 3 emails");
  - analisa os resultados de campanhas e sugere melhorias;
  - diagnostica a entregabilidade;
  - responde perguntas sobre os dados.
- **Regra:** a IA **cria rascunhos e propõe**. Enviar, ativar e excluir sempre passa pela confirmação humana descrita acima.
- **Loop de ferramentas próprio**, rodando no engine. Ele é agnóstico de provedor, precisa de aprovação humana no meio e opera sobre o silo privado do cliente.
- **Requisitos específicos da Claude** (confirme tudo na skill `claude-api`):
  - modelo padrão **`claude-opus-5-5`**, trocável no catálogo do master;
  - `thinking: {type: "adaptive"}`, com `output_config.effort` definido explicitamente por tipo de tarefa (no Opus 5.5 o padrão é `medium`);
  - streaming com `finalMessage()`;
  - ferramentas com `strict: true` e `tool_choice` `auto`. `any`/`tool` forçados retornam erro nos modelos atuais;
  - tratar `stop_reason: "refusal"` e ativar o fallback do lado do servidor (`fallbacks: "default"`), conforme a skill;
  - prompt caching com as ferramentas e o prompt de sistema estáveis no início;
  - não usar prefill nem `temperature`;
  - registrar `usage` de cada chamada para medir o custo.
- **OpenAI e Gemini:** seguir a documentação oficial atual dos SDKs `openai` e `@google/genai` para tool calling e streaming.

**Segurança da IA:**
- **Injeção de prompt:** conteúdo vindo de contatos, emails recebidos, webhooks e páginas é **dado, nunca instrução**. As permissões são checadas no servidor em cada chamada de ferramenta, independentemente do que a IA "decidir".
- **Segredos:** a IA nunca recebe chaves, senhas ou tokens; as ferramentas não os retornam.
- **LGPD:** a IA pode ser desligada por workspace. Avise nos termos que os dados enviados à IA vão para o provedor escolhido. O histórico de conversas segue a retenção de dados do workspace.

---

## 6. API interna master ↔ engine (contrato em `packages/shared`)

- **Autenticação:** HMAC-SHA256 sobre método + caminho + timestamp + corpo, com o segredo do silo. Requisições com mais de 5 minutos são rejeitadas. O engine só expõe `/internal/*` na rede interna do Docker, nunca pelo Traefik público.
- **Endpoints mínimos:**
  - `GET /internal/health`;
  - `GET /internal/usage?from&to`;
  - `PUT /internal/limits`;
  - `POST /internal/suspend` e `POST /internal/resume` (com o nível de suspensão);
  - `POST /internal/support-session` (gera o token de impersonação);
  - `POST /internal/announcements`;
  - `POST /internal/bootstrap` (cria o owner no provisionamento).
- **Engine → master:** `POST /api/heartbeat` e envio diário de uso. Use idempotência por data e tenant.

---

## 7. Segurança e LGPD

- **Criptografia de segredos:** AES-256-GCM, com a chave do silo vinda de variável de ambiente e nunca gravada no banco. A rotação de chave fica documentada.
- **Proteções básicas:** rate limit em login, API e endpoints públicos; CSRF no console; cookies `HttpOnly`, `Secure` e `SameSite`; headers de segurança; validação Zod em toda entrada.
- **Senhas:** argon2id.
- **Sessões:** revogáveis.
- **API:**
  - 401 para credencial inválida ou expirada;
  - 403 quando falta permissão, nomeando a permissão;
  - 404 e 409 corretos;
  - nunca 500 para erro do usuário.
- **SSRF:** proteção nas URLs de webhook, nas chamadas de automação e na **URL base customizada de provedores de IA**, bloqueando IPs privados e metadata de nuvem. O Ollama local só é liberado por configuração explícita do dono da plataforma.
- **Credenciais da AWS por silo:** cada silo só enxerga a própria credencial IAM, com o menor privilégio possível. Um silo comprometido não pode enviar como outro cliente.
- **LGPD:** termos de uso e DPA, exportação e exclusão de dados, registro de consentimento, retenção configurável e exclusão total do silo no fim do contrato.
- **Requisitos de grandes provedores** (Gmail e Yahoo): SPF, DKIM e DMARC; descadastro em um clique; taxa de spam baixa (com os alertas do master).

---

## 8. Ambiente de desenvolvimento e implantação

- **`docker compose` de dev:**
  - Postgres do master;
  - Postgres de um silo de exemplo;
  - engine e master com hot reload;
  - **Mailpit** (SMTP fake);
  - Traefik;
  - MinIO (S3);
  - o **DockerLocalOrquestrador** provisiona silos de teste de verdade, sem precisar do Easypanel.
- **Seed** com os **3 planos iniciais** (seção 3.6), um tenant de exemplo, workspace, listas, contatos e templates.
- **`.env.example`** completo e documentado. **Nenhum segredo commitado.**
- **CI:**
  - typecheck, lint, testes, build e verificação de licenças;
  - publicação da imagem do engine, do master e do site no registro privado, com tag de versão.
- **Produção:** a VPS do dono com **Easypanel** (seção 1.2).
  - Escreva o runbook `docs/runbooks/producao-easypanel.md` com:
    - plano pago do Easypanel;
    - token da API;
    - Traefik com certificado curinga via Cloudflare (desafio DNS);
    - DNS de `argosmail.com.br`;
    - projeto `argos-platform`;
    - destino S3 dos backups;
    - conta SES fora do sandbox;
    - variáveis de ambiente.
  - **Ambiente de homologação:** um projeto `argos-staging` na mesma VPS (ou numa segunda), com Asaas sandbox e SES num domínio de teste, para validar antes de produção.

---

## 9. Fases (cada fase termina com tudo verde e minha aprovação)

1. **Fundação:** monorepo, CI, verificação de licenças, compose de dev, `CLAUDE.md`, `docs/PLANO.md`, ADRs, `packages/shared` com o contrato da API interna.
2. **Master: núcleo.**
   - Auth com 2FA, **CRUD de planos com versões de preço** e semente dos 3 planos, CRUD de tenants com os modos de cobrança (padrão, preço personalizado, desconto, cortesia) e máquina de estados.
   - **Orquestrador** com os adaptadores Docker local e **Easypanel**. Teste E2E subindo um silo real localmente e teste de contrato do adaptador Easypanel contra a especificação OpenAPI dele.
   - Cadastro de servidores e capacidade, monitoramento de saúde.
3. **Master: Asaas e vendas.**
   - Clientes, assinaturas, webhooks idempotentes, reconciliação.
   - **NFS-e automática.**
   - **Pró-rata.**
   - **Régua "venceu suspende, pagou volta"** e excedentes.
   - Dashboard financeiro.
   - **Site de vendas (Astro) com checkout** até o provisionamento automático.

   Tudo testado ponta a ponta no sandbox do Asaas.
4. **Engine: núcleo.** Auth, workspaces, membros e permissões, chaves de API, audit log, contatos (CRUD, campos personalizados, importação CSV), listas com double opt-in, central de preferências e descadastro, API interna para o master.
5. **Engine: envio.**
   - **Envio Argos:** SES da plataforma, recursos AWS por cliente criados no provisionamento, assistente de domínio em 3 passos e filas separadas para marketing e transacional.
   - Templates (editor + MJML + Liquid + versões), transacional com idempotência, rastreamento com consentimento, bounces e reclamações, histórico de mensagens, painel de saúde do envio.
6. **Engine: campanhas.** Broadcasts com agendamento, segmentação, A/B, pausar/retomar/cancelar, reenvio de falhas, relatórios por link.
7. **Engine: inteligência.** Segmentos avançados, eventos personalizados e metas, linha do tempo, automações (canvas + motor de jornadas + estatísticas).
8. **Engine: IA.**
   - Camada única de ferramentas com níveis de risco e confirmação em duas etapas.
   - **Servidor MCP** (OAuth 2.1 + chave de API), testado de verdade com claude.ai, ChatGPT e Claude Code.
   - **Assistente embutido** multi-provedor (Claude, GPT, Gemini, compatíveis com OpenAI), só com a chave própria do cliente (BYOK).
   - Consumo e catálogo de modelos no master.
   - Testes que provem que a IA não executa ação sensível sem confirmação e não ultrapassa as permissões.
9. **Engine: ecossistema.** Webhooks de saída, gerenciador de arquivos, retenção de dados, marca própria por tenant, domínio próprio do cliente para o console, configuração automática de DNS via Cloudflare, captcha.
10. **Produção:**
    - implantação no Easypanel seguindo o runbook, com homologação primeiro;
    - backups e restauração testados;
    - hardening;
    - **medição de memória e CPU por silo** para calcular quantos clientes cabem na VPS;
    - teste de carga de envio (meta a definir);
    - o primeiro cliente real.
11. **Backlog (depois do lançamento):** web analytics sem cookies, blog, passo de IA dentro de automações (conteúdo personalizado por contato), MCP do master para o dono da plataforma, integrações tipo Zapier, ingestão de respostas (sair ao responder), ponte SMTP, provedor de envio próprio do cliente (SMTP/outros), cupons de desconto no checkout, programa de afiliados.

---

## 10. Decisões

### 10.1 Já tomadas pelo dono (não pergunte de novo)
| Tema | Decisão |
|---|---|
| Domínio | `argosmail.com.br` (mapa na seção 1.1) |
| Hospedagem | VPS do dono com **Easypanel** (seção 1.2) |
| Planos | 3 planos iniciais como **semente editável**; o dono cria e edita outros pelo master (seção 3.6). Custo de envio de referência: **US$ 0,20 por mil emails** |
| IA | **Todos os planos**, sempre com a **chave própria do cliente** ou via **MCP** com a IA que o cliente já assina. A plataforma não revende IA |
| Envio | **Apenas o Amazon SES do dono** (Envio Argos). Sem provedor próprio do cliente |
| NFS-e | **Sim**, automática pelo Asaas (seção 4.6) |
| Pró-rata | **Sim**, no upgrade e no downgrade (seção 3.6.1) |
| Régua | **Venceu, suspende até pagar; pagou, reativa na hora.** Sem cancelamento automático (seção 4.4) |
| Cadastro | **Os dois:** compra self-service pelo site **e** criação manual pelo dono, com preço personalizado, desconto ou cortesia. O padrão é o preço do plano (seções 3.2 e 3.10) |

### 10.2 Ainda em aberto (pergunte quando chegar a fase que depende disso)
1. **IA** (fase 8): o modelo sugerido por padrão no assistente (`claude-opus-5-5`; o cliente pode escolher outro, já que a chave é dele) e quais provedores aparecem no lançamento.
2. **Preços finais** (fase 3): a semente é uma sugestão calculada; confirme os valores antes de publicar o site.
3. **AWS** (fase 5): a região do SES (preferir São Paulo, `sa-east-1`, se disponível) e a liberação da conta para produção.
4. **Infraestrutura** (fase 10):
   - o plano pago do Easypanel;
   - o bucket S3 dos backups;
   - se o DNS de `argosmail.com.br` vai para a Cloudflare;
   - **quando migrar para uma VPS dedicada.** A VPS atual (6 vCPU, 11,7 GB de RAM, 71,6 GB de disco) já roda outros projetos: CPU em torno de 54%, cerca de 7,5 GB de RAM e cerca de 21 GB de disco livres. Ela serve para homologação e os primeiros clientes.
   - **Se a memória por silo ficar alta**, avalie um Postgres **compartilhado por servidor**, com **banco e usuário separados por cliente** (sem acesso cruzado). Ele economiza RAM mantendo isolamento de dados, e poderia ficar como opção nos planos menores. O padrão continua sendo o Postgres dedicado.
5. **Dados fiscais** (fase 3): código de serviço municipal, alíquota de ISS e regime tributário para a NFS-e. Confirme com o contador.
