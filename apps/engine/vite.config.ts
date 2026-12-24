import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defaultClientConditions, defineConfig } from 'vite';

// Console do cliente (SPA). Em produção, o build vai para dist/web e é servido pelo Fastify.
export default defineConfig({
  root: 'web',
  plugins: [react(), tailwindcss()],
  resolve: { conditions: ['@argos/source', ...defaultClientConditions] },
  build: { outDir: '../dist/web', emptyOutDir: true },
  server: {
    port: 5174,
    proxy: {
      '/v1': 'http://localhost:3000',
      '/console-api': 'http://localhost:3000',
      '/health': 'http://localhost:3000',
      '/public': 'http://localhost:3000',
      '/p/': 'http://localhost:3000',
    },
  },
});
