import { createI18n } from '@argos/ui';
import '@argos/ui/styles.css';
import { QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider } from '@tanstack/react-router';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { I18nextProvider } from 'react-i18next';
import { queryClient } from './api.ts';
import { loadBrand } from './brand.tsx';
import { messages } from './messages.ts';
import { createAppRouter } from './router.tsx';

const root = document.getElementById('root');
if (!root) throw new Error('elemento #root não encontrado');

const brand = await loadBrand();
const i18n = await createI18n(messages);
// Marca própria: o nome do produto em toda a interface passa a ser o do cliente.
if (brand?.custom) i18n.addResource('pt-BR', 'translation', 'app.name', brand.name);
const router = createAppRouter(queryClient);

createRoot(root).render(
  <StrictMode>
    <I18nextProvider i18n={i18n}>
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </I18nextProvider>
  </StrictMode>,
);
