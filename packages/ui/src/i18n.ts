import i18next, { type i18n, type Resource } from 'i18next';
import { initReactI18next } from 'react-i18next';

export const DEFAULT_LOCALE = 'pt-BR';

/** Cria a instância de i18n de um app. pt-BR é o idioma padrão e o de reserva. */
export async function createI18n(resources: Resource, locale: string = DEFAULT_LOCALE): Promise<i18n> {
  const instance = i18next.createInstance();
  await instance.use(initReactI18next).init({
    resources,
    lng: locale,
    fallbackLng: DEFAULT_LOCALE,
    interpolation: { escapeValue: false }, // o React já escapa
  });
  return instance;
}
