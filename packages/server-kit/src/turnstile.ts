/** Validação no servidor do token do Cloudflare Turnstile (`siteverify`). Usado no checkout e nos formulários públicos. */
export const TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

export interface CaptchaVerifier {
  verify(token: string, remoteIp: string | null): Promise<boolean>;
}

export class TurnstileVerifier implements CaptchaVerifier {
  readonly #secret: string;
  readonly #fetch: typeof fetch;

  constructor(secret: string, fetchImpl: typeof fetch = fetch) {
    this.#secret = secret;
    this.#fetch = fetchImpl;
  }

  async verify(token: string, remoteIp: string | null): Promise<boolean> {
    const form = new URLSearchParams({ secret: this.#secret, response: token });
    if (remoteIp) form.set('remoteip', remoteIp);
    try {
      const response = await this.#fetch(TURNSTILE_VERIFY_URL, {
        method: 'POST',
        body: form,
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) return false;
      const body: unknown = await response.json();
      return typeof body === 'object' && body !== null && (body as { success?: unknown }).success === true;
    } catch {
      return false;
    }
  }
}
