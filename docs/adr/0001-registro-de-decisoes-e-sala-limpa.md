# ADR-0001 — Registro de decisões e sala limpa

- **Status:** Aceito (2026-12-18)
- **Data:** 2026-12-18
- **Decisores:** dono da plataforma; Claude (proposta)

## Contexto

O Argos Mail atua no mesmo mercado de produtos existentes (Mailchimp, Brevo, Notifuse, Listmonk) e será
vendido como software proprietário. É preciso conseguir demonstrar, se um dia for questionado, que o código
foi escrito de forma independente (seção 0.1 da especificação).

## Decisão

1. **Sala limpa:** a única referência funcional é `PROMPT-ARGOS-MAIL.md`, que descreve comportamento, não
   implementação. Ninguém que trabalha no repositório acessa código, imagens Docker, especificações OpenAPI,
   telas ou assets de outras plataformas de email. Rotas, textos de interface, layout e estrutura de pastas
   são desenhados aqui.
2. **Prova de autoria:** o histórico do git, com commits pequenos e datados, e os ADRs deste diretório
   documentam como cada parte foi concebida.
3. **Fontes externas permitidas:** documentação oficial e pública de APIs que o produto consome (Asaas, AWS,
   Easypanel, Cloudflare, provedores de IA, MCP) e de bibliotecas de licença permissiva. Registros do que foi
   consultado ficam em `docs/integracoes/`.
4. **ADRs:** toda decisão de arquitetura relevante vira um ADR no formato de `0000-modelo.md`.

## Consequências

- Funcionalidades são implementadas a partir do comportamento descrito; quando a especificação não basta,
  pergunta-se ao dono em vez de "ver como o outro faz".
- O repositório tem licença proprietária ("todos os direitos reservados").

## Alternativas consideradas

- **Fazer fork ou adaptar um produto de código aberto:** descartado pelo dono por custo e conflito de
  licença e para ter a propriedade integral do produto.
