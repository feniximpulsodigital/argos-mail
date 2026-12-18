// Site de vendas (argosmail.com.br): estático, rápido para SEO.
// Sem `sharp` (libvips é LGPL, proibida pelo ADR-0008): imagens passam sem otimização em runtime
// e devem ser commitadas já otimizadas.
import sitemap from '@astrojs/sitemap';
import { defineConfig, passthroughImageService } from 'astro/config';

export default defineConfig({
  site: 'https://argosmail.com.br',
  output: 'static',
  image: { service: passthroughImageService() },
  integrations: [sitemap()],
});
