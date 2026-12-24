/**
 * Ritmo de envio (seção 5.6, regras do envio):
 * - token bucket na taxa por cliente definida pelo master, com prioridade: quem espera no fluxo
 *   transacional sempre recebe a próxima vaga antes do marketing;
 * - circuit breaker: depois de falhas seguidas do provedor, para por um tempo em vez de insistir;
 * - aquecimento: domínio recém-verificado tem um teto diário de marketing que sobe nas primeiras semanas.
 */

export type Priority = 'transactional' | 'marketing';

export interface LimiterClock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const realLimiterClock: LimiterClock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

export class PriorityRateLimiter {
  #rate: number;
  #tokens: number;
  #updatedAt: number;
  readonly #clock: LimiterClock;
  readonly #waiting: Record<Priority, (() => void)[]> = { transactional: [], marketing: [] };
  #pumping = false;

  constructor(ratePerSecond: number, clock: LimiterClock = realLimiterClock) {
    this.#rate = Math.max(ratePerSecond, 0.1);
    this.#tokens = Math.max(1, this.#rate);
    this.#clock = clock;
    this.#updatedAt = clock.now();
  }

  /** O master pode mudar a taxa a qualquer momento (PUT /internal/limits). */
  setRate(ratePerSecond: number): void {
    this.#refill();
    this.#rate = Math.max(ratePerSecond, 0.1);
    this.#tokens = Math.min(this.#tokens, Math.max(1, this.#rate));
  }

  get rate(): number {
    return this.#rate;
  }

  #refill(): void {
    const now = this.#clock.now();
    this.#tokens = Math.min(Math.max(1, this.#rate), this.#tokens + ((now - this.#updatedAt) / 1000) * this.#rate);
    this.#updatedAt = now;
  }

  acquire(priority: Priority): Promise<void> {
    return new Promise((resolve) => {
      this.#waiting[priority].push(resolve);
      void this.#pump();
    });
  }

  async #pump(): Promise<void> {
    if (this.#pumping) return;
    this.#pumping = true;
    try {
      for (;;) {
        const queue = this.#waiting.transactional.length > 0 ? this.#waiting.transactional : this.#waiting.marketing;
        if (queue.length === 0) return;
        this.#refill();
        if (this.#tokens >= 1) {
          this.#tokens -= 1;
          queue.shift()?.();
          continue;
        }
        await this.#clock.sleep(Math.ceil(((1 - this.#tokens) / this.#rate) * 1000));
      }
    } finally {
      this.#pumping = false;
    }
  }
}

export class CircuitBreaker {
  readonly #threshold: number;
  readonly #openMs: number;
  readonly #now: () => number;
  #failures = 0;
  #openedAt: number | null = null;

  constructor(options: { threshold?: number; openMs?: number; now?: () => number } = {}) {
    this.#threshold = options.threshold ?? 5;
    this.#openMs = options.openMs ?? 30_000;
    this.#now = options.now ?? (() => Date.now());
  }

  get state(): 'closed' | 'open' | 'half_open' {
    if (this.#openedAt === null) return 'closed';
    return this.#now() - this.#openedAt >= this.#openMs ? 'half_open' : 'open';
  }

  /** Aberto: não tenta (a mensagem volta para a fila). Meio aberto: deixa uma tentativa passar. */
  allow(): boolean {
    return this.state !== 'open';
  }

  success(): void {
    this.#failures = 0;
    this.#openedAt = null;
  }

  failure(): void {
    this.#failures += 1;
    if (this.state === 'half_open' || this.#failures >= this.#threshold) this.#openedAt = this.#now();
  }
}

/**
 * Teto diário de marketing por domínio nos primeiros dias depois da verificação (nulo = sem teto).
 * O transacional não tem teto: é o que o cliente mais precisa que chegue.
 */
const WARMUP_SCHEDULE: readonly { untilDay: number; perDay: number }[] = [
  { untilDay: 2, perDay: 500 },
  { untilDay: 4, perDay: 1_000 },
  { untilDay: 7, perDay: 2_500 },
  { untilDay: 10, perDay: 5_000 },
  { untilDay: 14, perDay: 10_000 },
  { untilDay: 21, perDay: 25_000 },
  { untilDay: 28, perDay: 50_000 },
];

export function warmupDailyCap(verifiedAt: Date | null, now: Date): number | null {
  if (!verifiedAt) return 0;
  const days = Math.floor((now.getTime() - verifiedAt.getTime()) / 86_400_000);
  return WARMUP_SCHEDULE.find((step) => days < step.untilDay)?.perDay ?? null;
}
