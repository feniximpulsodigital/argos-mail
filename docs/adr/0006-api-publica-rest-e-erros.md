# ADR-0006 — API pública REST e formato de erros

- **Status:** Aceito (2026-12-18)
- **Data:** 2026-12-18
- **Decisores:** dono da plataforma; Claude (proposta)

## Contexto

A seção 0.1 exige API REST orientada a recursos, sem estilo RPC `recurso.acao`; a seção 7 define códigos
de erro corretos e nunca 500 para erro do usuário.

## Decisão

- **Versão no caminho:** `/v1`. Recursos no plural, ações como subrecursos ou mudanças de estado
  (`POST /v1/broadcasts/{id}/pause` é aceitável quando a ação não é um CRUD).
- **JSON em `snake_case`**; datas em ISO 8601 UTC; dinheiro em centavos inteiros (ADR-0013).
- **Erros** em `application/problem+json` (RFC 9457): `type` (URI de documentação do erro), `title`, `status`,
  `detail`, `instance`, e extensões `errors[]` (validação campo a campo) e `required_permission` (403).
  Mapeamento: 400 requisição malformada · 401 credencial ausente/inválida/expirada · 402 conta suspensa ·
  403 falta permissão · 404 · 409 conflito/idempotência · 422 validação · 429 rate limit (`Retry-After`) ·
  5xx só para falha do servidor ou de dependência que vale tentar de novo.
- **Paginação por cursor** opaco (`cursor`, `limit`, resposta com `next_cursor`).
- **Idempotência** por cabeçalho `Idempotency-Key` em POSTs que criam efeito, além do `external_id` do
  transacional (seção 5.7).
- **OpenAPI** gerado a partir dos schemas Zod e publicado em `/v1/openapi.json`.
- **Autenticação:** chave de API como `Authorization: Bearer`; a chave tem prefixo identificável, só o hash
  fica no banco.

## Consequências

- Um único formato de erro serve a API, o console e as ferramentas de IA.
- Testes cobrem o código HTTP de cada caminho de erro.

## Alternativas consideradas

- **GraphQL:** mais complexo de proteger por permissão e de rate-limitar; integrações (n8n, Zapier) preferem REST.
- **Formato de erro próprio:** RFC 9457 é padrão e entendido por clientes HTTP.
