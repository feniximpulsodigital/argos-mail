// Site de vendas (argosmail.com.br): estático, rápido para SEO. Os planos e o checkout falam com a API
// pública do master no navegador (`PUBLIC_MASTER_API_URL`).
// Sem `sharp` (libvips é LGPL, proibida pelo ADR-0008): imagens passam sem otimização em runtime
// e devem ser commitadas já otimizadas.
import sitemap from '@astrojs/sitemap';
import { defineConfig, passthroughImageService } from 'astro/config';

// Páginas de fluxo (checkout e acompanhamento do pedido) não entram no sitemap.
const PRIVATE_PAGES = ['/assinar/', '/pedido/'];

export default defineConfig({
  site: 'https://argosmail.com.br',
  output: 'static',
  trailingSlash: 'ignore',
  image: { service: passthroughImageService() },
  integrations: [sitemap({ filter: (page) => !PRIVATE_PAGES.some((path) => new URL(page).pathname === path) })],
  // Pacotes internos: usa o código-fonte TS (condição `@argos/source`), como os outros apps.
  vite: {
    resolve: { conditions: ['@argos/source', 'module', 'browser', 'development|production'] },
    ssr: { resolve: { conditions: ['@argos/source', 'module', 'node', 'development|production'] } },
  },
});
