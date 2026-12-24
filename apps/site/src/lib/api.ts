/** Cliente da API pública do master (`/public/*`), usado pelos scripts do navegador. */
import { MASTER_API_URL } from './config.ts';

export type BillingCycle = 'monthly' | 'yearly';

export interface PublicPlan {
  id: string;
  slug: string;
  name: string;
  description: string;
  benefits: string[];
  highlighted: boolean;
  trial_days: number;
  monthly_cents: number;
  yearly_cents: number;
  limits: Record<string, number | null>;
  features: Record<string, boolean>;
  overage: { per_thousand_emails_cents: number; per_thousand_contacts_cents: number } | null;
}

export type SlugAvailability = { available: true; slug: string } | { available: false; reason: string };

export interface PostalAddress {
  postal_code: string;
  street: string;
  district: string;
  city: string;
  state: string;
}

export interface CheckoutResult {
  order_id: string;
  order_token: string;
  status: string;
  payment_url: string | null;
  trial_days: number;
}

export interface OrderStatus {
  order_id: string;
  status: 'pending_payment' | 'provisioning' | 'active' | 'suspended' | 'canceled' | 'deleted';
  slug: string;
  payment_url: string | null;
  pix_copy_paste: string | null;
  pix_qr_code_png_base64: string | null;
  progress: { done: number; total: number; failed: boolean };
  console_url: string | null;
}

/** Erro devolvido pelo master em `application/problem+json`. */
export class ApiError extends Error {
  readonly status: number;
  readonly fields: { path: string; message: string }[];

  constructor(status: number, message: string, fields: { path: string; message: string }[] = []) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.fields = fields;
  }
}

interface Problem {
  title?: string;
  detail?: string;
  errors?: { path: string; message: string }[];
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${MASTER_API_URL}${path}`, {
      ...init,
      headers: { accept: 'application/json', ...(init?.body ? { 'content-type': 'application/json' } : {}) },
    });
  } catch {
    throw new ApiError(0, 'Não foi possível falar com nossos servidores. Verifique sua conexão e tente de novo.');
  }
  if (!response.ok) {
    const problem = (await response.json().catch(() => ({}))) as Problem;
    throw new ApiError(
      response.status,
      problem.detail ?? problem.title ?? 'Algo deu errado. Tente de novo.',
      problem.errors ?? [],
    );
  }
  return (await response.json()) as T;
}

export const api = {
  plans: () => request<{ data: PublicPlan[] }>('/public/plans').then((body) => body.data),
  slugAvailability: (slug: string) =>
    request<SlugAvailability>(`/public/slug-availability?slug=${encodeURIComponent(slug)}`),
  postalCode: (cep: string) => request<PostalAddress>(`/public/postal-codes/${encodeURIComponent(cep)}`),
  checkout: (body: unknown) =>
    request<CheckoutResult>('/public/checkout', { method: 'POST', body: JSON.stringify(body) }),
  order: (id: string, token: string) =>
    request<OrderStatus>(`/public/orders/${encodeURIComponent(id)}?token=${encodeURIComponent(token)}`),
};

/** O token do pedido fica só no navegador de quem comprou. */
const ORDER_KEY = (id: string) => `argos-pedido:${id}`;

export function saveOrderToken(id: string, token: string): void {
  try {
    localStorage.setItem(ORDER_KEY(id), token);
  } catch {
    // Navegação privada sem armazenamento: a página do pedido avisa que os emails de confirmação e de
    // boas-vindas chegam mesmo assim.
  }
}

export function loadOrderToken(id: string): string | null {
  try {
    return localStorage.getItem(ORDER_KEY(id));
  } catch {
    return null;
  }
}
