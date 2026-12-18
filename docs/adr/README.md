# Registros de decisão de arquitetura (ADRs)

Cada decisão de arquitetura relevante vira um arquivo `NNNN-titulo.md` neste diretório, no formato do
[modelo](0000-modelo.md). ADRs não são editados depois de aceitos: uma mudança de rumo gera um ADR novo que
**substitui** o anterior (e o anterior recebe o status "Substituído por ADR-XXXX").

Status possíveis: **Proposto** → **Aceito** · **Rejeitado** · **Substituído**.

| #                                                 | Título                                           | Status |
| ------------------------------------------------- | ------------------------------------------------ | ------ |
| [0001](0001-registro-de-decisoes-e-sala-limpa.md) | Registro de decisões e sala limpa                | Aceito |
| [0002](0002-monorepo-e-stack.md)                  | Monorepo e stack                                 | Aceito |
| [0003](0003-silo-por-cliente-e-control-plane.md)  | Silo por cliente e control plane                 | Aceito |
| [0004](0004-orquestrador-com-adaptadores.md)      | Orquestrador com adaptadores e vários servidores | Aceito |
| [0005](0005-api-interna-hmac.md)                  | API interna master ↔ engine com HMAC             | Aceito |
| [0006](0006-api-publica-rest-e-erros.md)          | API pública REST e formato de erros              | Aceito |
| [0007](0007-dados-postgres-drizzle-pg-boss.md)    | Dados: PostgreSQL, Drizzle e pg-boss             | Aceito |
| [0008](0008-politica-de-licencas.md)              | Política de licenças                             | Aceito |
| [0009](0009-envio-gerenciado-ses.md)              | Envio gerenciado pelo Amazon SES                 | Aceito |
| [0010](0010-cobranca-asaas.md)                    | Cobrança com Asaas                               | Aceito |
| [0011](0011-camada-de-ferramentas-de-ia.md)       | Camada única de ferramentas de IA                | Aceito |
| [0012](0012-seguranca-e-segredos.md)              | Segurança e segredos                             | Aceito |
| [0013](0013-dinheiro-tempo-e-identificadores.md)  | Dinheiro, tempo e identificadores                | Aceito |
