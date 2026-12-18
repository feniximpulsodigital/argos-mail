import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defaultClientConditions, defineConfig } from 'vite';

// Painel Master (SPA). Em produção, o build vai para dist/web e é servido pelo Fastify.
export default defineConfig({
  root: 'web',
  plugins: [react(), tailwindcss()],
  resolve: { conditions: ['@argos/source', ...defaultClientConditions] },
  build: { outDir: '../dist/web', emptyOutDir: true },
  server: { port: 5173, proxy: { '/api': 'http://localhost:4000', '/health': 'http://localhost:4000' } },
});
