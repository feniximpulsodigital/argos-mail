# Runbook: produção no Easypanel

Guia para colocar o Argos Mail no ar, mantê-lo e recuperá-lo. Vale para o servidor principal (master,
site e os primeiros silos) e para os servidores extras (só silos). Comandos e campos das APIs externas
estão em [docs/integracoes/](../integracoes/); o que ainda precisa ser confirmado num Easypanel real está
marcado com **(confirmar)**.

## 1. Visão geral

```
Cloudflare (DNS da zona argosmail.com.br)
  ├─ argosmail.com.br / www   → site (Astro)            ┐
  ├─ painel.argosmail.com.br  → master (API + painel)   ├─ servidor principal (Easypanel)
  ├─ <slug>.argosmail.com.br  → engine do silo do cliente ┘   + silos
  └─ <slug>.argosmail.com.br  → engine em outro servidor (registro A criado pelo master)
Amazon SES (sa-east-1) · Asaas · GHCR (imagens) · S3 (backups e arquivos)
```

- **Projeto `argos-platform`** no servidor principal: Postgres 18 do master, app `master`, app `site`.
- **Um projeto `t-<slug>` por cliente** em qualquer servidor: Postgres 18 dedicado + app `engine`. O master
  cria tudo pela API do Easypanel; ninguém cria silo à mão.
- O cliente nunca vê o servidor. O master escolhe o servidor com vaga (limite de clientes e uso de
  memória/disco medidos) e cuida do DNS.

## 2. Antes de começar (contas e segredos)

| Item          | O que fazer                                                                                                                                                                                     |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| VPS           | Ubuntu LTS atual, com acesso por chave SSH. Instale o Easypanel pelo comando oficial da documentação em `easypanel.io/docs` (não copie de outro lugar).                                         |
| GitHub (GHCR) | Crie a tag `vX.Y.Z` para publicar `ghcr.io/<dono>/argos-engine` e `argos-master` (workflow `release.yml`). Pacotes **privados**; gere um token classic só com `read:packages` para o Easypanel. |
| Cloudflare    | Zona `argosmail.com.br`. Token com **Zone → DNS → Edit** só nessa zona (DNS da plataforma) e o id da zona.                                                                                      |
| AWS           | Conta com SES em `sa-east-1` fora do sandbox, usuário IAM do master (ver [aws-ses.md](../integracoes/aws-ses.md)).                                                                              |
| Asaas         | Conta de produção (e uma sandbox para homologação). A chave entra pelo painel do master, cifrada no banco.                                                                                      |
| S3            | Um bucket para backups (destino do Easypanel) e, se usar arquivos, um bucket para os arquivos dos clientes.                                                                                     |
| Turnstile     | Site key e secret de produção da Cloudflare.                                                                                                                                                    |

Gere os segredos do master uma vez e guarde **fora do servidor** (cofre de senhas):

```sh
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"   # MASTER_ENCRYPTION_KEY
```

> Perder a `MASTER_ENCRYPTION_KEY` significa perder as chaves dos silos e os tokens guardados. Ela não vai
> para o git nem para o backup do banco.

## 3. Homologação primeiro (`argos-staging`)

Monte tudo primeiro num projeto `argos-staging` (mesmo servidor ou outro), com:

- `SILO_BASE_DOMAIN=staging.argosmail.com.br` (silos em `<slug>.staging.argosmail.com.br`);
- Asaas **sandbox** (`$aact_hmlg_...`), `SES_MODE=aws` com um domínio de teste verificado, Turnstile de teste;
- o fluxo completo: cadastro no site → fatura sandbox paga → provisionamento → ativação → envio real para
  uma caixa sua → descadastro → webhook do SES chegando.

Só passe para produção com esse fluxo verde.

## 4. Servidor principal

1. **Postgres do master:** no projeto `argos-platform`, crie um serviço Postgres com imagem
   `postgres:18-alpine`, senha forte e backup diário para o S3 (recurso nativo do Easypanel).
2. **App master:** fonte = imagem `ghcr.io/<dono>/argos-master:X.Y.Z` com a credencial do GHCR; porta 4000.
   Variáveis (ver `apps/master/.env.example`):

   | Variável                                                   | Produção                                                                         |
   | ---------------------------------------------------------- | -------------------------------------------------------------------------------- |
   | `NODE_ENV`                                                 | `production`                                                                     |
   | `DATABASE_URL`                                             | URL interna do Postgres do master                                                |
   | `MASTER_ENCRYPTION_KEY`                                    | a chave gerada acima                                                             |
   | `MASTER_PUBLIC_URL` / `SITE_URL` / `PUBLIC_SITE_ORIGINS`   | `https://painel.argosmail.com.br` / `https://argosmail.com.br` / o mesmo site    |
   | `SILO_BASE_DOMAIN` / `SILO_PUBLIC_SCHEME`                  | `argosmail.com.br` / `https`                                                     |
   | `ENGINE_IMAGE`                                             | `ghcr.io/<dono>/argos-engine:X.Y.Z` (até registrar a versão padrão no painel)    |
   | `ENGINE_REGISTRY_USERNAME` / `ENGINE_REGISTRY_PASSWORD`    | usuário do GitHub + token `read:packages` (o Easypanel baixa a imagem do silo)   |
   | `MASTER_INTERNAL_URL`                                      | URL pela qual os engines alcançam o master **(confirmar a rede entre projetos)** |
   | `SMTP_URL` / `MAIL_FROM`                                   | SMTP do SES (emails de sistema)                                                  |
   | `SES_MODE` / `AWS_REGION` / `AWS_ACCOUNT_ID` + credenciais | `aws` / `sa-east-1` / a conta                                                    |
   | `TURNSTILE_SECRET_KEY`                                     | secret de produção                                                               |
   | `PLATFORM_DNS_CLOUDFLARE_TOKEN` / `_ZONE_ID`               | token e zona da Cloudflare (DNS dos silos)                                       |

3. **Domínio** `painel.argosmail.com.br` → app master, HTTPS ligado.
4. **App site:** build do `apps/site` com `PUBLIC_MASTER_API_URL=https://painel.argosmail.com.br` e a
   site key do Turnstile; domínio `argosmail.com.br`.
5. **Primeiro acesso:** dentro do container do master,
   `node dist/server/users/cli.js --email voce@... --name "..."` (o mesmo que
   `pnpm --filter @argos/master user:create` em dev); o 2FA é configurado no primeiro login.
6. **No painel:** Configurações → Asaas (chave de produção e webhook); Servidores → cadastre este servidor
   (URL da API do Easypanel, token, id do destino S3 de backup, **IP público**, limite de clientes);
   Versões do engine → registre `X.Y.Z` como padrão.

## 5. DNS

- Na Cloudflare: `argosmail.com.br`, `www` e `painel` apontando para o servidor principal (A, sem proxy
  até confirmar o certificado do Easypanel).
- **Silos:** com `PLATFORM_DNS_CLOUDFLARE_*` configurado e o IP público preenchido em cada servidor, o
  passo `create_domain` do provisionamento cria (ou corrige) o registro A `<slug>.argosmail.com.br` → IP do
  servidor do silo. Sem isso, o passo registra `dns: not_configured` e o DNS fica por sua conta (um
  wildcard `*.argosmail.com.br` só serve enquanto houver um único servidor).
- Domínio próprio do console (plano com o recurso): o cliente cria um CNAME para `<slug>.argosmail.com.br`;
  o engine verifica e o master liga o host no Easypanel **(confirmar a emissão do certificado)**.

## 6. Servidores extras

1. Instale o Easypanel na VPS nova e gere um token da API.
2. Cadastre um destino S3 de backup nela (no painel do Easypanel) e anote o id.
3. No master: Servidores → Novo servidor (URL, token, id do backup, IP público, limite de clientes).
4. Pronto: os próximos clientes podem cair nele. Para tirar um servidor da fila, use o status
   `draining` (não recebe clientes novos) ou limite 0.

## 7. Atualizar o engine (versões e ondas)

1. `git tag vX.Y.Z && git push origin vX.Y.Z` → o workflow `Release` publica as imagens.
2. Painel → Versões do engine → registrar `X.Y.Z` com a imagem `ghcr.io/<dono>/argos-engine:X.Y.Z`.
3. **Canário:** na página de um cliente de teste, "Atualizar este cliente". Confira o console dele.
4. **Ondas:** em Versões, defina o tamanho da onda (ex.: 5, depois 20, depois o resto) e "Iniciar onda".
   Cada silo é atualizado e conferido pelo health (status `ok` e versão `X.Y.Z`). Se um falhar, ele
   **volta sozinho** para a imagem anterior, a onda para e abre o alerta crítico `engine_rollout_halted`.
5. **Rollback de um cliente:** página do cliente → "Voltar para a versão anterior".
6. Quando todos estiverem na versão, marque-a como **padrão** (clientes novos nascem nela).

As migrations do engine são só para frente: um rollback de imagem roda a versão anterior sobre o banco
já migrado. Toda migration precisa ser compatível com a versão anterior (adicionar coluna/tabela, nunca
renomear ou apagar na mesma versão).

## 8. Backups

- **Silos:** o master agenda, no provisionamento, o backup diário (03:00, retenção de 14) do banco de cada
  silo para o destino S3 do servidor (`silos/t-<slug>`). "Forçar backup agora" na página do cliente
  dispara o mesmo backup (`listDatabaseBackups` → `runDatabaseBackup`).
- **Master:** backup diário do Postgres do master pelo mesmo recurso do Easypanel.
- **Status dos backups no painel:** a API do Easypanel não documenta o formato das respostas de
  `listDatabaseBackups` **(confirmar)**; até lá, confira os arquivos no bucket uma vez por semana e mantenha
  o alerta de falha do próprio Easypanel ligado.
- A `MASTER_ENCRYPTION_KEY` e os `.env` ficam no cofre, nunca no bucket dos backups.

### Restauração (testada)

Ensaio automatizado: `apps/engine/src/ops/restore-drill.int.test.ts` (roda no `pnpm test:integration`).
Com 200 mil contatos: **dump em 1,3 s (6,2 MB), restauração em 2,6 s**, contagem idêntica em todas as
tabelas (medido em 2026-12-25, Docker local).

Restaurar um silo em produção:

1. Pare o engine do cliente (painel do Easypanel ou `stopEngine`), para nada gravar durante a restauração.
2. Pelo Easypanel: serviço Postgres do silo → Backups → restaurar o arquivo escolhido
   (`restoreDatabaseBackup`) **(confirmar o fluxo na interface)**.
3. Ou à mão, com um dump `pg_dump -Fc` baixado do bucket:

   ```sh
   # dentro do container do Postgres do silo (t-<slug>_db)
   createdb -U argos silo_restaurado
   pg_restore -U argos -d silo_restaurado --no-owner -j 2 /tmp/silo.dump
   # confira contagens (contacts, messages, subscriptions) e então troque:
   psql -U argos -d postgres -c "ALTER DATABASE argos_engine RENAME TO argos_engine_antigo;"
   psql -U argos -d postgres -c "ALTER DATABASE silo_restaurado RENAME TO argos_engine;"
   ```

4. Suba o engine. Ele aplica as migrations que faltarem no boot. Confira o health no painel do master.
5. Registre data, cliente, arquivo usado e tempo total na seção 11.

## 9. Hardening (checklist)

- [ ] Firewall: só 22 (SSH), 80 e 443 abertos para fora; a porta do painel do Easypanel restrita ao seu IP
      ou atrás de VPN.
- [ ] SSH só com chave, sem login de root por senha; atualizações automáticas de segurança do Ubuntu.
- [ ] Docker com rotação de logs (o Easypanel usa `json-file`; limite de tamanho).
- [ ] Todos os usuários do master com 2FA (obrigatório no primeiro login).
- [ ] Segredos só em variáveis de ambiente do Easypanel e no cofre; nenhum em arquivo dentro da imagem.
- [ ] Rotação do segredo interno de um silo: o engine aceita dois em `INTERNAL_API_SECRETS` (novo,
      antigo) durante a troca. A rotação pelo painel ainda não existe (backlog); hoje é manual.
- [ ] Cabeçalhos de segurança: master e engine mandam `Strict-Transport-Security`, `X-Content-Type-Options`,
      `X-Frame-Options`, `Referrer-Policy` e uma CSP mínima (`frame-ancestors`, `base-uri`, `object-src`).
- [ ] Imagens rodam como usuário `node` (sem root), com `HEALTHCHECK`.
- [ ] Teste o alerta: derrube o engine de um silo de teste e veja o alerta "fora do ar" no painel.

## 10. Capacidade

Medição de um silo real com a imagem de produção (`pnpm --filter @argos/engine measure:silo`,
Postgres 18, Docker local, 2026-12-25):

| Situação                                      | Engine (RAM / CPU)                 | Postgres (RAM / CPU)              |
| --------------------------------------------- | ---------------------------------- | --------------------------------- |
| Ocioso                                        | 144 MiB / 3%                       | 58 MiB / 3%                       |
| Carga (importação de 50 mil + ~9 req/s, 60 s) | média 265, pico 356 MiB / pico 80% | média 98, pico 108 MiB / pico 62% |
| Depois da carga                               | 190 MiB / 2%                       | 90 MiB / 0,5%                     |

Leitura: um silo ocioso usa **~200 MiB**, um silo com uso normal fica em **~280–300 MiB** e o pico medido
foi **~465 MiB**. Os limites dos planos (Essencial 512 MB + 512 MB) cobrem o pico com folga. Para um VPS
com 12 GB de RAM, reservando ~2 GB para o sistema, o Easypanel e o master, cabem **~30 clientes**
(10 GB ÷ 300 MiB, com folga para picos alternados). Defina o "Máximo de clientes" do servidor por essa
conta e deixe o limite de memória em 80%: o master mede o uso real a cada 5 minutos e para de mandar
clientes novos acima disso. Refaça a medição na homologação, com um silo enviando campanha pelo SES.

## 11. Registro de operações

| Data | O quê | Quem | Resultado / tempo |
| ---- | ----- | ---- | ----------------- |
|      |       |      |                   |
