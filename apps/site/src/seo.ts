export interface SeoInput {
  title: string;
  description: string;
  path: string;
}

export interface SeoTags {
  title: string;
  description: string;
  canonical: string;
  openGraph: Record<string, string>;
}

const SITE_URL = 'https://argosmail.com.br';
const SITE_NAME = 'Argos Mail';

/** Metadados de SEO e Open Graph de uma página. */
export function buildSeo({ title, description, path }: SeoInput): SeoTags {
  const canonical = new URL(path, SITE_URL).toString();
  const fullTitle = title === SITE_NAME ? title : `${title} | ${SITE_NAME}`;
  return {
    title: fullTitle,
    description,
    canonical,
    openGraph: {
      'og:type': 'website',
      'og:site_name': SITE_NAME,
      'og:locale': 'pt_BR',
      'og:title': fullTitle,
      'og:description': description,
      'og:url': canonical,
    },
  };
}
