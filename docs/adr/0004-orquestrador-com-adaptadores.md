# ADR-0004 — Orquestrador com adaptadores e vários servidores

- **Status:** Aceito (2026-12-18)
- **Data:** 2026-12-18
- **Decisores:** dono da plataforma; Claude (proposta)

## Contexto

Produção roda numa VPS com Easypanel, controlado pela sua API REST (seção 1.2). Em desenvolvimento e nos
testes, o Easypanel não está disponível (e o plano gratuito permite só 3 projetos). A VPS atual é
compartilhada e vai lotar; o desenho precisa suportar mais servidores.

## Decisão

- Interface `Orchestrator` no master, com operações de alto nível: `createSilo`, `startSilo`, `stopSilo`,
  `restartSilo`, `updateImage`, `updateEnv`, `addDomain`, `configureDbBackup`, `getBackupStatus`,
  `destroySilo`, `getServerCapacity`. O código de negócio só conhece a interface.
- **`EasypanelOrchestrator`** (produção): projeto `t-<slug>` com serviço Postgres e serviço app, domínios,
  variáveis, limites de CPU/memória do plano e backup nativo para S3. Os endpoints exatos são conferidos no
  `openapi.json` atual do Easypanel antes da implementação; esse arquivo fica versionado em `infra/easypanel/`
  e alimenta um **teste de contrato**.
- **`DockerLocalOrchestrator`** (dev e testes): dockerode, uma rede por silo, labels do Traefik de dev.
- **Servidores** são cadastro do master (URL e token criptografado do Easypanel de cada um). Cada tenant fica
  vinculado a um servidor. O master escolhe o servidor com capacidade e **bloqueia** novos provisionamentos
  acima de 80% de RAM ou disco. Não usamos o modo cluster do Easypanel.
- **Provisionamento** é uma sequência de passos persistidos e idempotentes; reexecutar continua do passo
  que falhou.

## Consequências

- Testes E2E sobem silos reais localmente, sem Easypanel.
- Trocar de infraestrutura no futuro (Kubernetes, Coolify, outra) é um novo adaptador.
- O adaptador Easypanel depende de uma API de terceiros que pode mudar; o teste de contrato detecta isso.

## Alternativas consideradas

- **Chamar a API do Easypanel direto no código de negócio:** acopla e impede testar localmente.
- **Docker Swarm/Kubernetes direto:** mais trabalho operacional; o dono já opera o Easypanel.
