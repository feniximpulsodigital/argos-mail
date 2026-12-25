import { describe, expect, it } from 'vitest';
import { CloudflarePlatformDns, PlatformDnsError } from './platform-dns.ts';

interface Call {
  method: string;
  url: string;
  body: unknown;
  auth: string | null;
}

function fakeCloudflare(existing: { id: string; type: string; name: string; content: string }[]) {
  const calls: Call[] = [];
  const fetchFn: typeof fetch = (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? 'GET';
    calls.push({
      method,
      url,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
      auth: new Headers(init?.headers).get('authorization'),
    });
    const result = method === 'GET' ? existing : { id: 'novo' };
    return Promise.resolve(Response.json({ success: true, errors: [], result }));
  };
  return { calls, fetchFn };
}

describe('DNS da plataforma (Cloudflare)', () => {
  it('cria o registro A sem proxy quando não existe', async () => {
    const { calls, fetchFn } = fakeCloudflare([]);
    const dns = new CloudflarePlatformDns({ token: 'tok', zoneId: 'zona1', fetch: fetchFn });
    await expect(dns.pointA('Loja.argosmail.com.br', '203.0.113.7')).resolves.toBe('created');
    expect(calls[0]).toMatchObject({
      method: 'GET',
      url: 'https://api.cloudflare.com/client/v4/zones/zona1/dns_records?name=loja.argosmail.com.br',
      auth: 'Bearer tok',
    });
    expect(calls[1]).toMatchObject({
      method: 'POST',
      url: 'https://api.cloudflare.com/client/v4/zones/zona1/dns_records',
      body: { type: 'A', name: 'loja.argosmail.com.br', content: '203.0.113.7', ttl: 1, proxied: false },
    });
  });

  it('não mexe no que já está certo e corrige o IP errado', async () => {
    const same = fakeCloudflare([{ id: 'r1', type: 'A', name: 'loja.argosmail.com.br', content: '203.0.113.7' }]);
    await expect(
      new CloudflarePlatformDns({ token: 't', zoneId: 'z', fetch: same.fetchFn }).pointA(
        'loja.argosmail.com.br',
        '203.0.113.7',
      ),
    ).resolves.toBe('unchanged');
    expect(same.calls).toHaveLength(1);

    const moved = fakeCloudflare([{ id: 'r1', type: 'A', name: 'loja.argosmail.com.br', content: '198.51.100.1' }]);
    await expect(
      new CloudflarePlatformDns({ token: 't', zoneId: 'z', fetch: moved.fetchFn }).pointA(
        'loja.argosmail.com.br',
        '203.0.113.7',
      ),
    ).resolves.toBe('updated');
    expect(moved.calls[1]).toMatchObject({
      method: 'PATCH',
      url: expect.stringContaining('/dns_records/r1') as string,
    });
  });

  it('recusa quando o nome já tem outro tipo de registro e repassa o erro da API', async () => {
    const cname = fakeCloudflare([{ id: 'c', type: 'CNAME', name: 'loja.argosmail.com.br', content: 'x.example' }]);
    await expect(
      new CloudflarePlatformDns({ token: 't', zoneId: 'z', fetch: cname.fetchFn }).pointA(
        'loja.argosmail.com.br',
        '1.2.3.4',
      ),
    ).rejects.toThrow(PlatformDnsError);

    const denied: typeof fetch = () =>
      Promise.resolve(
        Response.json(
          { success: false, errors: [{ code: 10000, message: 'Authentication error' }], result: null },
          { status: 403 },
        ),
      );
    await expect(
      new CloudflarePlatformDns({ token: 't', zoneId: 'z', fetch: denied }).pointA('a.argosmail.com.br', '1.2.3.4'),
    ).rejects.toThrow('Cloudflare respondeu 403: Authentication error');
  });
});
