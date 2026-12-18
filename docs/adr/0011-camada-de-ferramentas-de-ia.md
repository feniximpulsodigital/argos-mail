# ADR-0011 — Camada única de ferramentas de IA

- **Status:** Aceito (2026-12-18)
- **Data:** 2026-12-18
- **Decisores:** dono da plataforma; Claude (proposta)

## Contexto

A seção 5.15 pede duas portas para a IA operar a conta do cliente (servidor MCP e assistente embutido) sobre
uma única camada de ferramentas, com níveis de risco, confirmação humana para ações sensíveis e as mesmas
permissões e audit log da API. A IA é sempre por conta do cliente (BYOK ou MCP), em todos os planos.

## Decisão

- **Definição única** de cada ferramenta: nome, descrição (pt-BR e en), schema Zod de entrada e saída,
  permissão exigida, nível de risco (`read`, `write`, `sensitive`) e anotações MCP derivadas do nível
  (`readOnlyHint`, `destructiveHint`, `idempotentHint`).
- **Execução** sempre pelos mesmos services da API REST, com o contexto do usuário/chave; permissão checada
  no servidor em toda chamada, independentemente do que o modelo pedir.
- **Ações sensíveis em duas etapas:** `prepare_<ação>` devolve um resumo legível e um token de confirmação de
  uso único, curto prazo, vinculado ao usuário, ao workspace e ao hash exato dos parâmetros; só a ferramenta
  `confirm_action` executa. No assistente embutido, a confirmação é um cartão clicado pelo humano.
- **Nomes de ferramentas em inglês `snake_case`** (convenção de código), com descrições bilíngues. O
  `preparar_*`/`confirmar_*` da especificação corresponde a `prepare_*`/`confirm_action`.
- **Saídas** nunca contêm segredos (teste automatizado sobre todas as ferramentas); conteúdo vindo de contatos,
  emails, webhooks e páginas é marcado como dado não confiável.
- **Assistente:** adaptador comum de provedor (Anthropic, OpenAI, Gemini, compatível com OpenAI) e loop de
  ferramentas próprio no engine. Chaves BYOK criptografadas com a chave do silo. URL base customizada passa
  pela proteção SSRF. Parâmetros específicos de cada SDK (inclusive os da Claude listados na espec.) são
  confirmados na skill `claude-api` e nas documentações oficiais na Fase 8.
- **Catálogo de modelos** vem da API de modelos de cada provedor; nada fixo no código além do sugerido
  configurável no master.

## Consequências

- MCP e assistente têm exatamente o mesmo poder e as mesmas travas.
- Novas funcionalidades do produto ganham ferramentas de IA reaproveitando o service.

## Alternativas consideradas

- **Ferramentas separadas para MCP e assistente:** duplica regras e abre brechas.
- **Confirmação só no prompt:** um modelo induzido por injeção poderia pular; o token no servidor impede.
