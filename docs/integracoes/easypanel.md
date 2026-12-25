# Integração: API do Easypanel

- **Consultado em:** 2026-12-18
- **Fonte:** `https://easypanel.io/openapi.json` (OpenAPI 3.1.1, "Easypanel API" versão 2.32.2), versionado em
  [`infra/easypanel/openapi.json`](../../infra/easypanel/openapi.json) e usado pelo teste de contrato do
  `EasypanelOrchestrator`.

## Conexão

- Base: `https://<painel>/api` (o exemplo da especificação usa `https://demo.easypanel.io/api`).
- Autenticação: cabeçalho `Authorization: Bearer <token>` (esquema `bearerAuth`). O token é gerado no painel
  (ou pelo login da própria API); o master o guarda criptografado por servidor.
- Estilo **RPC**: operações `GET /<operação>?param=...` para leitura e `POST /<operação>` com corpo JSON para escrita.
  (A API do Argos Mail continua REST; isto é só o cliente do Easypanel.)

## Operações usadas pelo adaptador

| Objetivo                                | Operação                                                                                                                    | Campos obrigatórios (request)                                                                                                                                               |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pode criar projeto (licença)            | `GET /canCreateProject`                                                                                                     | —                                                                                                                                                                           |
| Criar projeto `t-<slug>`                | `POST /createProject`                                                                                                       | `name` (`^[a-z0-9-_]+$`)                                                                                                                                                    |
| Inspecionar projeto                     | `GET /inspectProject`                                                                                                       | `projectName`                                                                                                                                                               |
| Destruir projeto                        | `POST /destroyProject`                                                                                                      | `name`                                                                                                                                                                      |
| Postgres do silo                        | `POST /createPostgresService`                                                                                               | `projectName`, `serviceName`; opcionais usados: `image`, `databaseName`, `user`, `password`, `resources`, `command`, `backup`                                               |
| Recursos do Postgres                    | `POST /updatePostgresResources`                                                                                             | `projectName`, `serviceName`, `resources`                                                                                                                                   |
| Engine (app)                            | `POST /createAppService`                                                                                                    | `projectName`, `serviceName`; opcionais usados: `source` (`{ type: "image", image, username?, password? }`), `env`, `resources`, `deploy`                                   |
| Trocar imagem                           | `POST /updateAppSourceImage`                                                                                                | `projectName`, `serviceName`, `image`                                                                                                                                       |
| Variáveis de ambiente                   | `POST /updateAppEnv`                                                                                                        | `projectName`, `serviceName`; `env` é uma string no formato `.env`                                                                                                          |
| Limites de CPU/memória                  | `POST /updateAppResources`                                                                                                  | `projectName`, `serviceName`, `resources.{cpuLimit,cpuReservation,memoryLimit,memoryReservation}`                                                                           |
| Implantar / iniciar / parar / reiniciar | `POST /deployAppService`, `/startAppService`, `/stopAppService`, `/restartAppService`                                       | `projectName`, `serviceName`                                                                                                                                                |
| Domínio                                 | `POST /createDomain`                                                                                                        | `id`, `host`, `https`, `path`, `wildcard`, `middlewares`, `certificateResolver`, `destinationType: "service"`, `serviceDestination.{projectName,serviceName,port,protocol}` |
| Domínio próprio do console (Fase 9)     | `GET /listDomains`, `POST /deleteDomain`, `POST /createDomain`                                                              | `listDomains`: `projectName`, `serviceName`; `deleteDomain`: `id`; o domínio do cliente usa o id `<projeto>-console`                                                        |
| Backup do banco                         | `POST /createDatabaseBackup`                                                                                                | `projectName`, `serviceName`, `databaseName`, `enabled`, `schedule`, `storageProviderId`, `storageProviderPath` (+ `retention`)                                             |
| Status dos backups                      | `GET /listDatabaseBackups`                                                                                                  | `projectName`, `serviceName`                                                                                                                                                |
| Destino S3 dos backups                  | `POST /createS3Provider`, `GET /listStorageProviders`                                                                       | (configurado uma vez por servidor)                                                                                                                                          |
| Capacidade do servidor                  | `GET /getLegacyMonitorSystemStats` (CPU, memória, disco atuais) ou `GET /getMetricsSystemStats` (Prometheus, por intervalo) | —                                                                                                                                                                           |

## O que a especificação NÃO garante (a confirmar num Easypanel real antes da Fase 10)

1. **Respostas sem schema:** todas as respostas são `anyOf [{}, {not: {}}]`. O adaptador valida as respostas
   com schemas Zod tolerantes e falha com mensagem clara se o formato for outro.
2. **Unidades de `resources`:** não documentadas. O adaptador assume **memória em MB** e **CPU em núcleos**
   (como no painel). Confirmar.
3. **Nome do host interno** de um serviço (para o engine achar o Postgres e o master achar o engine): o adaptador
   assume `<projeto>_<serviço>` (convenção do Easypanel). Confirmar.
4. **Rede entre projetos:** cada projeto tem rede Docker isolada ("Creates an empty project and its isolated Docker
   network"). Confirmar como o master (projeto `argos-platform`) alcança a porta interna (3001) do engine de cada
   silo sem expô-la publicamente.
5. **Certificado do domínio próprio do console:** o adaptador cria o domínio com `https: true` e
   `certificateResolver` vazio por padrão (opção `customDomainCertificateResolver` para trocar). Confirmar num
   Easypanel real que o Let's Encrypt emite o certificado para um host de cliente e que `deleteDomain` remove o
   roteamento sem reiniciar o serviço.
6. **Postgres padrão** da operação é `postgres:17`; o adaptador envia `postgres:18-alpine` explicitamente (ADR-0007).
