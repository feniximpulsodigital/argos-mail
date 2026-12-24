import { generateEncryptionKey } from '@argos/server-kit';
import { describe, expect, it } from 'vitest';
import { SiloKeys } from '../security/keys.ts';
import { detectProvider, isFreeEmailDomain, nameserverOwner } from './dns.ts';
import { CircuitBreaker, PriorityRateLimiter, warmupDailyCap, type LimiterClock } from './throttle.ts';
import { applyTracking, readTrackingToken } from './tracking.ts';

/** Relógio manual: `sleep` avança o tempo na hora (o teste não espera de verdade). */
function manualClock(): LimiterClock & { time: number } {
  const clock = {
    time: 0,
    now: () => clock.time,
    sleep: (ms: number) => {
      clock.time += ms;
      return Promise.resolve();
    },
  };
  return clock;
}

describe('fila com prioridade', () => {
  it('o transacional não espera uma campanha grande: pega a próxima vaga', async () => {
    const clock = manualClock();
    const limiter = new PriorityRateLimiter(10, clock);
    const order: string[] = [];
    // Uma campanha de 1.000 emails já esperando o ritmo...
    const marketing = Array.from({ length: 1000 }, (_, index) =>
      limiter.acquire('marketing').then(() => order.push(`m${String(index)}`)),
    );
    await Promise.resolve();
    // ...e chega um transacional.
    const transactional = limiter.acquire('transactional').then(() => order.push('t'));
    await Promise.all([...marketing, transactional]);
    // A rajada inicial (10 vagas) já tinha saído; o transacional é o primeiro depois dela.
    expect(order.indexOf('t')).toBeLessThanOrEqual(11);
    expect(order).toHaveLength(1001);
    // 1.001 envios a 10/s: ~99 s no relógio manual, sem estourar a taxa.
    expect(clock.time).toBeGreaterThanOrEqual(99_000);
    expect(clock.time).toBeLessThan(101_000);
  });

  it('respeita a nova taxa definida pelo master', async () => {
    const clock = manualClock();
    const limiter = new PriorityRateLimiter(1, clock);
    limiter.setRate(100);
    await Promise.all(Array.from({ length: 200 }, () => limiter.acquire('marketing')));
    expect(clock.time).toBeLessThanOrEqual(2_000);
  });
});

describe('circuit breaker', () => {
  it('abre depois de falhas seguidas, deixa uma tentativa passar depois do intervalo e fecha no sucesso', () => {
    let now = 0;
    const breaker = new CircuitBreaker({ threshold: 3, openMs: 1000, now: () => now });
    breaker.failure();
    breaker.failure();
    expect(breaker.allow()).toBe(true);
    breaker.failure();
    expect(breaker.state).toBe('open');
    expect(breaker.allow()).toBe(false);
    now = 1000;
    expect(breaker.state).toBe('half_open');
    breaker.failure();
    expect(breaker.allow()).toBe(false);
    now = 2000;
    breaker.success();
    expect(breaker.state).toBe('closed');
  });
});

describe('aquecimento de domínio novo', () => {
  it('teto diário de marketing sobe nas primeiras semanas e some depois', () => {
    const verified = new Date('2026-12-01T12:00:00Z');
    const day = (n: number) => new Date(verified.getTime() + n * 86_400_000);
    expect(warmupDailyCap(null, day(0))).toBe(0);
    expect(warmupDailyCap(verified, day(0))).toBe(500);
    expect(warmupDailyCap(verified, day(3))).toBe(1000);
    expect(warmupDailyCap(verified, day(15))).toBe(25_000);
    expect(warmupDailyCap(verified, day(30))).toBeNull();
  });
});

describe('DNS', () => {
  it('reconhece o gerenciador pelos NS e recusa email gratuito', () => {
    expect(detectProvider(['ada.ns.cloudflare.com.'])).toEqual({ id: 'cloudflare', name: 'Cloudflare' });
    expect(detectProvider(['a.dns.br', 'b.dns.br'])?.name).toBe('Registro.br');
    expect(detectProvider(['ns1.fenixcriacoes.com.br'])).toBeNull();
    expect(nameserverOwner(['ns1.fenixcriacoes.com.br'])).toBe('fenixcriacoes.com.br');
    expect(nameserverOwner(['ns1.hospedagem.net'])).toBe('hospedagem.net');
    expect(isFreeEmailDomain('Gmail.com')).toBe(true);
    expect(isFreeEmailDomain('uol.com.br')).toBe(true);
    expect(isFreeEmailDomain('vanessazuhl.com.br')).toBe(false);
  });
});

describe('rastreamento', () => {
  const keys = new SiloKeys(generateEncryptionKey());
  const html =
    '<html><body><a href="https://loja.test/a?x=1&amp;y=2">A</a> <a data-argos-notrack href="https://loja.test/b">B</a> ' +
    '<a href="mailto:oi@loja.test">C</a> <a href="https://silo.test/p/descadastro/tok">Sair</a> ' +
    '<a href="https://loja.test/prefs">Prefs</a></body></html>';

  it('reescreve só os links rastreáveis, guarda os originais e acrescenta o pixel', () => {
    const out = applyTracking(keys, html, {
      messageId: 'm-1',
      baseUrl: 'https://silo.test/',
      opens: true,
      clicks: true,
      untracked: ['https://loja.test/prefs'],
    });
    expect(out.links).toEqual(['https://loja.test/a?x=1&y=2']);
    expect(out.html).toContain('href="https://loja.test/b"');
    expect(out.html).toContain('href="mailto:oi@loja.test"');
    expect(out.html).toContain('href="https://silo.test/p/descadastro/tok"');
    expect(out.html).toContain('href="https://loja.test/prefs"');
    expect(out.html).toMatch(/<img src="https:\/\/silo\.test\/t\/o\/[^"]+" width="1" height="1"[^>]*\/><\/body>/);
    const token = /\/t\/c\/([^"]+)/.exec(out.html)?.[1] ?? '';
    expect(readTrackingToken(keys, token)).toEqual({ messageId: 'm-1', kind: 'c', link: 0 });
    expect(readTrackingToken(new SiloKeys(generateEncryptionKey()), token)).toBeNull();
  });

  it('sem rastreamento, o HTML fica igual', () => {
    expect(applyTracking(keys, html, { messageId: 'm', baseUrl: 'https://s', opens: false, clicks: false })).toEqual({
      html,
      links: [],
    });
  });
});
