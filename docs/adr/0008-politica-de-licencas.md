# ADR-0008 — Política de licenças

- **Status:** Proposto (depende das respostas P1 e P2 de `docs/PLANO.md`)
- **Data:** 2026-12-18
- **Decisores:** dono da plataforma; Claude (proposta)

## Contexto
A seção 0.2 permite só licenças permissivas (MIT, MIT-0, ISC, BSD-2/3, Apache-2.0, 0BSD, Unlicense) e
proíbe GPL, LGPL, AGPL, SSPL, BSL/BUSL, Elastic, Commons Clause e "source-available", com verificação no CI
que falhe o build.

Na prática, o ecossistema JavaScript traz dependências transitivas com outras licenças **permissivas** que a
lista original não cita, e que reprovariam o build sem trazer risco jurídico:

| Licença | Exemplo de pacote | Natureza |
|---|---|---|
| BlueOak-1.0.0 | `glob`, `lru-cache`, `minimatch` (versões recentes) | permissiva |
| CC0-1.0 | vários pacotes de dados/tipos | domínio público |
| Python-2.0 | `argparse` (via `js-yaml`) | permissiva |
| CC-BY-4.0 | `caniuse-lite` (via Vite/browserslist) | dados, exige atribuição |
| MPL-2.0 | `lightningcss` (via Tailwind v4, só no build) | copyleft fraco, por arquivo |

E há dois casos que exigem atenção:
- **`sharp`** embute `libvips` (**LGPL-3.0**). O Astro usa `sharp` por padrão para otimizar imagens.
- **MinIO** (citado para o S3 de dev) é **AGPL-3.0**. Não é dependência de código, mas um container de dev.

## Decisão (proposta)
1. **Allowlist:** MIT, MIT-0, ISC, BSD-2-Clause, BSD-3-Clause, Apache-2.0, 0BSD, Unlicense,
   **BlueOak-1.0.0, CC0-1.0, Python-2.0, CC-BY-4.0**.
2. **MPL-2.0 só em dependência de build** (devDependency que não entra na imagem final), com **exceção
   nominal por pacote** listada abaixo e revisada em PR. Hoje: `lightningcss` e seus binários de plataforma.
3. **Proibidas sem exceção:** GPL, LGPL, AGPL, SSPL, BSL/BUSL, Elastic, Commons Clause, source-available,
   e pacotes sem licença declarada.
4. **`sharp` proibido.** O site Astro usa o serviço de imagem passthrough e imagens já otimizadas.
5. **S3 de dev:** SeaweedFS (Apache-2.0) no lugar de MinIO.
6. **Verificação:** `pnpm licenses` roda `license-checker-rseidelsohn` sobre as dependências de produção e de
   desenvolvimento com a allowlist; falha o CI. Um teste com fixture prova que a verificação reprova um pacote
   GPL. Imagens Docker finais só contêm dependências de produção.
7. **Serviços externos** (PostgreSQL, Traefik, Mailpit, Easypanel) rodam como processos separados, não são
   distribuídos com o produto e não entram na verificação de pacotes; mesmo assim, preferimos os de licença
   permissiva (PostgreSQL License, MIT).

### Exceções nominais aprovadas
| Pacote | Licença | Escopo | Motivo |
|---|---|---|---|
| `lightningcss` (+ `lightningcss-*` de plataforma) | MPL-2.0 | só build | dependência do Tailwind v4; não é distribuído |

## Consequências
- O build não quebra por licenças permissivas legítimas; a política continua bloqueando copyleft.
- Toda nova exceção exige alteração deste ADR (ou ADR novo) e aprovação do dono.

## Alternativas consideradas
- **Manter a allowlist original estrita:** obriga a evitar Vite e Tailwind v4, ou a criar exceções caso a caso
  sem critério.
- **Tailwind v3 (sem lightningcss):** possível, mas é uma versão antiga; fica como plano B se o dono não
  aceitar MPL-2.0 em build.
