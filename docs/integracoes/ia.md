# IA: MCP e assistente (seção 5.15)

Este documento registra as fontes consultadas, a forma de cada integração e as decisões tomadas na
Fase 8. A arquitetura geral está no [ADR-0011](../adr/0011-camada-de-ferramentas-de-ia.md).

## Fontes consultadas (dezembro de 2026)

| Assunto          | Fonte                                                            | O que foi usado                                                                                                                                                                                                                                                                                                                                                                                     |
| ---------------- | ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| MCP              | Especificação em modelcontextprotocol.io, revisão **2026-07-28** | Transporte Streamable HTTP sem estado: sem sessão, sem `initialize` e `_meta` em cada pedido, com os cabeçalhos `MCP-Protocol-Version`, `Mcp-Method` e `Mcp-Name`. Validação de `Origin`. Notificação responde 202.                                                                                                                                                                                 |
| MCP, autorização | Mesma especificação, seção Authorization                         | RFC 9728 (metadados do recurso protegido) e RFC 8414. PKCE S256. `resource` (RFC 8707) com conferência da audiência. `iss` na resposta (RFC 9207). Client ID Metadata Documents. DCR (RFC 7591) mantido por compatibilidade. 401 com `WWW-Authenticate: Bearer resource_metadata=…`.                                                                                                                |
| SDK do MCP       | `@modelcontextprotocol/server` 2.6 (Apache-2.0)                  | `createMcpHandler` (fetch web), `McpServer.registerTool` com schema Zod e modo legado sem estado para clientes da revisão anterior. O SDK **não** implementa o servidor de autorização: ele é nosso.                                                                                                                                                                                                |
| Claude           | Skill `claude-api` (carregada antes do código)                   | SDK oficial `@anthropic-ai/sdk`. Loop manual com aprovação humana. `thinking: adaptive` mais `output_config.effort` explícito. Ferramentas `strict` com `eager_input_streaming` e `tool_choice: auto`. Tratamento de `refusal`, `max_tokens` e `schema_enforcement_failed`. `fallbacks: "default"` com o beta `server-side-fallback-2026-07-01`. Cache automático. Sem prefill e sem `temperature`. |
| OpenAI           | SDK `openai` 7.82                                                | API Responses com `store: false`, raciocínio cifrado reenviado e itens `function_call` / `function_call_output`. O provedor compatível (Groq, Together, Ollama…) usa Chat Completions com `baseURL`.                                                                                                                                                                                                |
| Gemini           | SDK `@google/genai` 3.12                                         | API Interactions (`ai.interactions.create`, `store: false`), passos `function_call` / `function_result` e `ai.models.list()` para os modelos.                                                                                                                                                                                                                                                       |

## Servidor MCP (`/mcp`)

- **Duas gerações de cliente.** A revisão 2026-07-28 é atendida sem estado. Clientes que ainda abrem com
  `initialize` usam o modo legado do SDK, sem sessão (GET e DELETE respondem 405).
- **Credenciais.**
  - Token OAuth (`amo_…`) para claude.ai e ChatGPT.
  - Chave de API (`am_…`) como Bearer, para Claude Code, Cursor e n8n.
  - Sem credencial válida: 401 com o endereço dos metadados.
- **Permissões.** `tools/list` mostra só o que a credencial pode usar, e a permissão é conferida de novo
  em cada chamada. O token OAuth limita até o owner: a IA nunca recebe mais do que foi concedido na tela
  de consentimento. Uma permissão retirada do usuário depois também deixa de valer para o token.
- **Proteções.**
  - `Origin` diferente do console é recusado (DNS rebinding).
  - Rate limit por token.
  - A conta suspensa bloqueia o `/mcp` (402).
  - A chave geral da plataforma ou do workspace desligada responde 403 `required_permission: ai`.
- **Auditoria.** Tudo entra no audit log como `via MCP (<cliente>)`. Cada chamada é contada em
  `ai_calls` e no uso diário (`mcp_tool_calls`), que vai para o master.

### Servidor de autorização

| Endpoint                                      | Uso                                                                                                                                                            |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/.well-known/oauth-protected-resource[/mcp]` | Metadados do recurso (RFC 9728)                                                                                                                                |
| `/.well-known/oauth-authorization-server`     | Metadados do servidor (RFC 8414)                                                                                                                               |
| `GET /oauth/authorize`                        | Valida o pedido e leva à tela `/oauth/consent` do console. A tela pede login e escolhe workspace e permissões. Um pedido inválido **nunca** redireciona.       |
| `POST /oauth/token`                           | Troca de código (PKCE obrigatório, código de uso único, 5 min) e refresh com **rotação**: o refresh antigo deixa de valer. Acesso dura 1 h e refresh, 30 dias. |
| `POST /oauth/register`                        | Registro dinâmico, só de clientes públicos                                                                                                                     |
| `POST /oauth/revoke`                          | RFC 7009                                                                                                                                                       |

O `client_id` também pode ser a URL https de um documento de metadados (CIMD). Esse documento é
buscado com a proteção SSRF e guardado por 24 h. Os redirecionamentos aceitos são:

- https;
- http só em loopback;
- esquema próprio de aplicativo, exceto `javascript:`, `data:`, `file:`, `vbscript:` e `blob:`.

A página **IA → Conectar sua IA** lista e revoga as conexões.

## Camada de ferramentas

O MCP e o assistente usam o mesmo catálogo (`apps/engine/src/ai/tools/catalog.ts`). Cada ferramenta
tem schema Zod, permissão, nível de risco e anotações MCP, e chama o mesmo service da API.

- **Leitura:** resumo do workspace, contatos, listas, segmentos, templates (com prévia), remetentes,
  campanhas e relatório, automações e estatísticas, entregabilidade.
- **Escrita segura** (sempre rascunho): contato, inscrição, segmento, template, campanha e automação.
- **Sensíveis:** enviar campanha, enviar transacional, ativar automação, excluir contato e importar em
  massa (até 1000 contatos). Funcionam assim:
  - `prepare_<ação>` devolve um resumo legível e grava a intenção.
  - No **MCP**, devolve um `confirmation_token` (prefixo `cfm_`, 10 min, só o hash fica no banco). A
    execução exige `confirm_action` com o token e a ação certa, pela mesma credencial e pelo mesmo canal.
  - No **assistente**, o modelo **nunca** vê o token e não tem `confirm_action`. A pessoa confirma ou
    recusa no cartão do console.
  - O token só é consumido depois de passar em todas as checagens (credencial, canal, ação, uso,
    validade). Falha na execução depois de consumido fica registrada no cartão.

## Assistente (BYOK)

- **Provedores:** Claude, OpenAI, Gemini e compatível com OpenAI. A chave do cliente é cifrada
  (AES-256-GCM, chave do silo), e a tela só mostra o final (`…1234`).
- **URL base do provedor compatível:** passa pela proteção SSRF em toda conexão. Rede privada (Ollama na
  mesma máquina) só com `AI_ALLOW_PRIVATE_BASE_URL=true`, separado de `OUTBOUND_ALLOW_PRIVATE_NETWORKS`.
- **Modelos:** vêm da API de modelos de cada provedor, com a conta do cliente. O master envia o
  catálogo: provedores habilitados e modelo sugerido. A sugestão padrão é a **Claude `claude-opus-5-5`**,
  como a especificação pede. A skill `claude-api` recomenda hoje `claude-opus-5-6`, mas esse modelo exige
  retenção de dados de 30 dias; a troca é feita no master, sem código. OpenAI e Gemini não têm modelo
  sugerido fixo: o cliente escolhe da lista.
- **Loop:** o loop é nosso e vale para todos os provedores. Tem no máximo 8 turnos por mensagem, e cada
  resultado de ferramenta é cortado em 60 mil caracteres.
- **Histórico:** fica em formato neutro, mais a resposta original do provedor, que é reenviada sem
  alteração (blocos de raciocínio da Claude, raciocínio cifrado da OpenAI, passos do Gemini).
- **Contexto da tela:** vai junto da mensagem (por exemplo, `templates · template <id>`).
- **Dados como dados:** o prompt de sistema manda tratar conteúdo de contatos, emails e webhooks como
  dado, nunca como instrução. A defesa real, porém, é estrutural: o assistente não tem ferramenta que
  execute ação sensível sem o clique humano. O teste de injeção prova isso.
- **Registro de uso:** cada turno grava tokens (entrada, saída, cache) em `ai_calls`, e o pedido conta em
  `ai_assistant_requests`.

## Master

- **Configurações → Inteligência artificial:**
  - chave geral, que desliga MCP e assistente em todos os clientes;
  - catálogo de provedores, com habilitado e modelo sugerido.
  - As mudanças são reaplicadas na hora em todos os silos ativos, junto com os limites do plano.
- **Cliente → IA:**
  - uso dos últimos 30 dias (pedidos ao assistente e chamadas MCP);
  - bloquear ou liberar, com motivo, que entra no histórico e no audit log.
- **Alerta `ai_usage_spike`:** abre quando o consumo do dia passa de 500 chamadas **e** de 5× a média
  dos 7 dias anteriores.
- **Regra final:** a IA vale num silo quando `plano.ai_enabled && chave geral && !bloqueio do cliente`.

## Pendências

- **Teste real com claude.ai, ChatGPT e Claude Code:** depende de um silo com URL pública e HTTPS, o que
  fica para a homologação da Fase 10. O fluxo foi coberto por testes de integração: DCR, PKCE, refresh
  com rotação, revogação, escopo e cliente legado. O roteiro e o resultado entram aqui depois.
