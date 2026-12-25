/**
 * Gerenciador de arquivos (seção 5.13). Duas partes:
 * - regras do service (tipo, cota do plano, confirmação pelo tamanho real, link público) com o
 *   bucket em memória;
 * - o caminho real: URL pré-assinada aceita por um servidor S3-compatível (SeaweedFS, o mesmo do
 *   compose de dev) e conferida por HEAD.
 */
import { CreateBucketCommand, S3Client } from '@aws-sdk/client-s3';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootstrapBody, startEngineHarness, type ConsoleClient, type EngineHarness } from '../testing/harness.ts';
import { MemoryObjectStore, S3ObjectStore } from './store.ts';

interface UploadOut {
  file: { id: string; status: string; url: string };
  upload: { url: string; method: string; headers: Record<string, string> };
}

describe('regras (bucket em memória)', () => {
  let h: EngineHarness;
  let owner: ConsoleClient;
  const store = new MemoryObjectStore();

  beforeAll(async () => {
    h = await startEngineHarness({ objectStore: store });
    const body = bootstrapBody();
    owner = await h.setupOwner({
      ...body,
      settings: { ...body.settings, limits: { ...body.settings.limits, file_storage_mb: 1 } },
    });
  }, 120_000);

  afterAll(async () => {
    await h.close();
  });

  const requestUpload = (payload: Record<string, unknown>) =>
    owner.request({ method: 'POST', url: '/v1/files', payload });

  it('upload, confirmação e link público estável', async () => {
    const created = await requestUpload({ name: 'Logo da Loja.PNG', content_type: 'image/png', size_bytes: 1000 });
    expect(created.statusCode, created.body).toBe(201);
    const { file, upload } = created.json<UploadOut>();
    expect(file.status).toBe('pending');
    expect(upload.headers['content-type']).toBe('image/png');
    expect(file.url).toMatch(/\/f\/[0-9a-f-]+\/logo-da-loja\.png$/);

    // Antes do envio chegar ao bucket, a confirmação é recusada.
    expect((await owner.request({ method: 'POST', url: `/v1/files/${file.id}/confirmation` })).statusCode).toBe(409);
    const key = decodeURI(new URL(upload.url).pathname.slice(1));
    store.put(key, Buffer.alloc(900), 'image/png');
    const confirmed = await owner.request({ method: 'POST', url: `/v1/files/${file.id}/confirmation` });
    expect(confirmed.statusCode, confirmed.body).toBe(200);
    expect(confirmed.json<{ status: string; size_bytes: number }>()).toMatchObject({
      status: 'ready',
      size_bytes: 900,
    });

    const listed = await owner.request({ method: 'GET', url: '/v1/files' });
    expect(listed.json<{ data: { id: string }[]; storage: { used_bytes: number } }>()).toMatchObject({
      data: [{ id: file.id }],
      storage: { used_bytes: 900 },
    });

    const pub = await h.publicApp.inject({ method: 'GET', url: new URL(file.url).pathname });
    expect(pub.statusCode).toBe(302);
    expect(pub.headers.location).toContain(encodeURI(key));

    expect((await owner.request({ method: 'DELETE', url: `/v1/files/${file.id}` })).statusCode).toBe(204);
    expect(store.objects.has(key)).toBe(false);
    expect((await h.publicApp.inject({ method: 'GET', url: new URL(file.url).pathname })).statusCode).toBe(404);
  });

  it('recusa tipo perigoso e passa da cota do plano', async () => {
    const html = await requestUpload({ name: 'pagina.html', content_type: 'text/html', size_bytes: 10 });
    expect(html.statusCode).toBe(422);
    const big = await requestUpload({
      name: 'grande.pdf',
      content_type: 'application/pdf',
      size_bytes: 2 * 1024 * 1024,
    });
    expect(big.statusCode).toBe(422);
    expect(big.json<{ resource: string }>().resource).toBe('file_storage_mb');
  });

  it('arquivo maior que o informado é descartado na confirmação', async () => {
    const created = await requestUpload({ name: 'foto.jpg', content_type: 'image/jpeg', size_bytes: 100 });
    const { file, upload } = created.json<UploadOut>();
    const key = decodeURI(new URL(upload.url).pathname.slice(1));
    store.put(key, Buffer.alloc(5000), 'image/jpeg');
    const confirmed = await owner.request({ method: 'POST', url: `/v1/files/${file.id}/confirmation` });
    expect(confirmed.statusCode).toBe(422);
    expect(store.objects.has(key)).toBe(false);
  });

  it('upload abandonado some no job diário', async () => {
    const created = await requestUpload({ name: 'esquecido.pdf', content_type: 'application/pdf', size_bytes: 50 });
    expect(created.statusCode).toBe(201);
    expect(await h.services.files.purgeAbandoned()).toBe(0);
    h.clock.advanceMs(25 * 3_600_000);
    expect(await h.services.files.purgeAbandoned()).toBe(1);
  });
});

describe('S3 de verdade (SeaweedFS)', () => {
  let container: StartedTestContainer;
  let endpoint = '';

  beforeAll(async () => {
    container = await new GenericContainer('chrislusf/seaweedfs:latest')
      .withCommand(['server', '-s3', '-s3.config=/etc/seaweedfs/s3.json', '-dir=/data', '-volume.max=0'])
      .withCopyContentToContainer([
        {
          content: JSON.stringify({
            identities: [
              {
                name: 'teste',
                credentials: [{ accessKey: 'teste', secretKey: 'segredo-de-teste' }],
                actions: ['Admin', 'Read', 'Write', 'List'],
              },
            ],
          }),
          target: '/etc/seaweedfs/s3.json',
        },
      ])
      .withExposedPorts(8333)
      .withWaitStrategy(Wait.forListeningPorts())
      .start();
    endpoint = `http://${container.getHost()}:${String(container.getMappedPort(8333))}`;
    const admin = new S3Client({
      region: 'us-east-1',
      endpoint,
      forcePathStyle: true,
      credentials: { accessKeyId: 'teste', secretAccessKey: 'segredo-de-teste' },
    });
    // O SeaweedFS pode levar alguns segundos para aceitar o S3 depois de abrir a porta.
    for (let i = 0; ; i++) {
      try {
        await admin.send(new CreateBucketCommand({ Bucket: 'argos-files' }));
        break;
      } catch (error) {
        if (i > 30) throw error;
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }
  }, 180_000);

  afterAll(async () => {
    await container.stop();
  });

  it('o navegador envia pela URL pré-assinada; HEAD confere; tipo diferente é recusado', async () => {
    const store = new S3ObjectStore({
      bucket: 'argos-files',
      region: 'us-east-1',
      endpoint,
      forcePathStyle: true,
      accessKeyId: 'teste',
      secretAccessKey: 'segredo-de-teste',
    });
    const key = 'tenant/ws/arquivo/logo.png';
    const upload = await store.presignUpload(key, 'image/png', 300);
    expect(upload.url).toContain('X-Amz-Signature=');
    expect(upload.url).not.toContain('segredo-de-teste');

    const wrong = await fetch(upload.url, {
      method: 'PUT',
      headers: { 'content-type': 'text/html' },
      body: '<b>x</b>',
    });
    expect(wrong.ok).toBe(false);

    const body = Buffer.from('89504e470d0a1a0a', 'hex');
    const ok = await fetch(upload.url, { method: 'PUT', headers: upload.headers, body });
    expect(ok.status, await ok.text()).toBe(200);
    expect(await store.head(key)).toEqual({ size: body.length, contentType: 'image/png' });

    const download = await fetch(await store.presignDownload(key, 60));
    expect(Buffer.from(await download.arrayBuffer())).toEqual(body);

    await store.remove(key);
    expect(await store.head(key)).toBeNull();
  });
});
