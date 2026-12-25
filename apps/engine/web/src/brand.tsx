/**
 * Marca em vigor no console (white-label): nome, logo e cores vêm de `/console-api/brand` (público),
 * carregados antes da primeira tela. As cores entram nas variáveis do tema (`--color-brand-*`).
 */
export interface Brand {
  name: string;
  logo_url: string | null;
  primary_color: string;
  accent_color: string;
  custom: boolean;
}

let current: Brand | null = null;

export function currentBrand(): Brand | null {
  return current;
}

export async function loadBrand(): Promise<Brand | null> {
  try {
    const response = await fetch('/console-api/brand', { credentials: 'same-origin' });
    if (!response.ok) return null;
    current = (await response.json()) as Brand;
  } catch {
    current = null;
  }
  if (current?.custom) applyBrand(current);
  return current;
}

export function applyBrand(brand: Brand): void {
  const root = document.documentElement.style;
  root.setProperty('--color-brand-600', brand.primary_color);
  root.setProperty('--color-brand-700', `color-mix(in oklch, ${brand.primary_color} 85%, black)`);
  root.setProperty('--color-brand-50', `color-mix(in oklch, ${brand.primary_color} 8%, white)`);
  document.title = brand.name;
}

/** Logo da marca própria (só https), para o topo do console e da tela de entrada. */
export function BrandLogo({ className }: { className?: string }) {
  const brand = current;
  if (!brand?.custom || !brand.logo_url?.startsWith('https://')) return null;
  return <img src={brand.logo_url} alt="" className={className ?? 'h-8 w-auto'} />;
}
