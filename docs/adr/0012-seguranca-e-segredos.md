# ADR-0012 — Segurança e segredos

- **Status:** Aceito (2026-12-18)
- **Data:** 2026-12-18
- **Decisores:** dono da plataforma; Claude (proposta)

## Contexto

A seção 7 define os requisitos de segurança e LGPD; o produto guarda credenciais de terceiros (Asaas,
Easypanel, AWS, chaves de IA, tokens da Cloudflare) e dados pessoais de contatos.

## Decisão

- **Criptografia de segredos em banco:** AES-256-GCM com nonce aleatório por valor e versão de chave no
  envelope (`v1:nonce:ciphertext:tag`), para permitir **rotação** (reencriptação em segundo plano). A chave vem
  de variável de ambiente (uma por silo; uma para o master) e nunca é gravada no banco. Runbook de rotação em
  `docs/runbooks/`.
- **Senhas:** argon2id com parâmetros revisados por ADR. **2FA TOTP** com códigos de recuperação guardados como hash.
- **Sessões** em banco, revogáveis, cookie `HttpOnly; Secure; SameSite=Lax`; **CSRF** por token sincronizado no
  console; cabeçalhos de segurança (CSP, HSTS, `X-Content-Type-Options`, `Referrer-Policy`, `frame-ancestors`).
- **Chaves de API** e tokens de uso único guardados só como hash; comparação em tempo constante.
- **Rate limit** em login, API, MCP e rotas públicas (por IP e por credencial).
- **SSRF:** um único validador de URL de saída (webhooks, automações, URL base de IA) resolve o DNS e bloqueia
  IPs privados, loopback, link-local e metadata de nuvem, inclusive após redirecionamento; Ollama local só com
  liberação explícita do dono.
- **Logs:** pino com `redact` para cabeçalhos de autorização, tokens, senhas e chaves; nunca logar corpo de
  requisição com segredo.
- **LGPD:** exportação e exclusão de contato, hash com chave do email para manter supressões, registro de
  consentimento, retenção configurável e exclusão total do silo no fim do contrato.

## Consequências

- Vazamento do banco sem a variável de ambiente não expõe segredos.
- A rotação de chave é uma operação planejada e documentada.

## Alternativas consideradas

- **KMS gerenciado (AWS KMS) para envelope encryption:** mais forte, mas adiciona dependência e latência por
  silo; pode ser adotado depois trocando a origem da chave mestra.
