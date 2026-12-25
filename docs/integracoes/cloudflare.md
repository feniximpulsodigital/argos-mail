# Integração: API da Cloudflare (DNS automático do domínio de envio)

- **Consultado em:** 2026-12-25
- **Fontes (documentação oficial):**
  - `https://developers.cloudflare.com/api/` (base, autenticação, envelope de resposta)
  - `https://developers.cloudflare.com/api/resources/zones/methods/list/` (`GET /zones?name=`)
  - `https://developers.cloudflare.com/api/resources/dns/subresources/records/methods/list/`
  - `https://developers.cloudflare.com/api/resources/dns/subresources/records/methods/create/`
  - `https://developers.cloudflare.com/fundamentals/api/get-started/create-token/` (token com escopo)

## Conexão

- Base: `https://api.cloudflare.com/client/v4`; cabeçalho `Authorization: Bearer <token>`.
- Resposta: envelope `{ success, errors: [{ code, message }], messages, result }`.
- Permissões que o cliente dá ao token: **Zone → Zone → Read** e **Zone → DNS → Edit**, limitado à zona do
  domínio.

## Operações usadas (`apps/engine/src/sending/cloudflare.ts`)

| Objetivo                 | Operação                                       | Observação                                                                                                 |
| ------------------------ | ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Achar a zona             | `GET /zones?name=<domínio>`                    | `name` compara exato; o adaptador sobe pelos domínios-pai (`mail.loja.com.br` → `loja.com.br` → `com.br`). |
| Ver registros existentes | `GET /zones/{zone_id}/dns_records?type=&name=` | `name` é atalho de `name.exact`.                                                                           |
| Criar registro           | `POST /zones/{zone_id}/dns_records`            | `type`, `name`, `content`, `ttl: 1` (automático), `proxied: false` em CNAME, `priority` em MX, `comment`.  |

## Regras do Argos Mail

- **O token não é guardado:** chega no corpo de `POST /v1/sending-domains/{id}/cloudflare-setups`, é usado na
  hora e descartado. Não vai para o log (`*.api_token` está na redação do pino) nem para o registro de
  atividades (só os resultados).
- **Nunca sobrescreve:** registro igual já existente → `exists`; mesmo nome com outro valor → `conflict` (o
  cliente ajusta à mão); DMARC já existente → `skipped` (o do cliente é mantido).
- TXT vai entre aspas (exigência da Cloudflare para `content` de TXT).
- Erros: token inválido ou sem permissão e zona não encontrada → 422; falha da API da Cloudflare → 503.
- Teste: `apps/engine/src/silo/branding.int.test.ts` (fetch simulado que confere corpo e cabeçalhos).
