import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { checkOutboundUrl, isBlockedAddress, OutboundError, postOutbound, STRICT_POLICY } from './outbound.ts';

describe('proteção SSRF das chamadas de saída', () => {
  it('bloqueia endereços privados, locais, de metadata e reservados (IPv4 e IPv6)', () => {
    for (const address of [
      '127.0.0.1',
      '10.1.2.3',
      '172.16.0.1',
      '192.168.1.10',
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
      '::1',
      '::',
      'fd00::1',
      'fe80::1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '::ffff:a9fe:a9fe',
    ]) {
      expect(isBlockedAddress(address), address).toBe(true);
    }
    for (const address of ['8.8.8.8', '177.71.0.10', '2804:14c::1'])
      expect(isBlockedAddress(address), address).toBe(false);
  });

  it('recusa URL privada, local, sem http(s) ou com credenciais antes de conectar', () => {
    for (const url of [
      'http://127.0.0.1/x',
      'http://169.254.169.254/latest/meta-data/',
      'http://[::1]:8080/',
      'http://localhost:3000/',
      'http://servico.internal/',
      'ftp://exemplo.com.br/',
      'https://usuario:senha@exemplo.com.br/',
      'nao é url',
    ]) {
      expect(() => checkOutboundUrl(url, STRICT_POLICY), url).toThrow(OutboundError);
    }
    expect(checkOutboundUrl('https://hooks.exemplo.com.br/argos', STRICT_POLICY).hostname).toBe('hooks.exemplo.com.br');
  });

  it('com a política estrita, nem um servidor local de verdade recebe a chamada', async () => {
    let hits = 0;
    const server = createServer((_req, res) => {
      hits++;
      res.end('ok');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    try {
      await expect(
        postOutbound(`http://127.0.0.1:${String(port)}/`, '{}', {}, { policy: STRICT_POLICY }),
      ).rejects.toMatchObject({
        retryable: false,
      });
      // Liberado (dev/testes), o mesmo servidor responde; 4xx não é retentável, 5xx é.
      const ok = await postOutbound(
        `http://127.0.0.1:${String(port)}/`,
        '{}',
        {},
        { policy: { allowPrivateNetworks: true } },
      );
      expect(ok.status).toBe(200);
      expect(hits).toBe(1);
    } finally {
      server.close();
    }
  });
});
