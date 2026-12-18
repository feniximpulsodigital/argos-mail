import { createI18n } from '@argos/ui';
import '@argos/ui/styles.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { I18nextProvider } from 'react-i18next';
import { App } from './App.tsx';
import { messages } from './messages.ts';

const root = document.getElementById('root');
if (!root) throw new Error('elemento #root não encontrado');

const i18n = await createI18n(messages);

createRoot(root).render(
  <StrictMode>
    <I18nextProvider i18n={i18n}>
      <App />
    </I18nextProvider>
  </StrictMode>,
);
