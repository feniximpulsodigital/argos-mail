/**
 * Critério de aceite das Fases 2 e 4: criar um cliente em cortesia no master → o DockerLocalOrchestrator
 * sobe um silo real → bootstrap cria o owner → o owner ativa a conta pelo email de boas-vindas → no
 * console: contato, lista, inscrição, importação CSV (worker de verdade) e chave de API → o suporte do
 * master entra no console com motivo e a entrada aparece no registro de atividades do cliente.
 */
import { expect, test } from '@playwright/test';
import { emailHeaders, waitForEmail } from '../src/mailpit.ts';
import { loginOwner } from '../src/owner.ts';
import { SILO_SLUG_PREFIX } from '../src/settings.ts';

const slug = `${SILO_SLUG_PREFIX}${Date.now().toString(36)}`;
const customer = {
  name: 'Responsável E2E',
  email: `${slug}@cliente-e2e.test`,
  password: 'senha-do-cliente-e2e-2026',
};

test('cliente em cortesia ganha um silo e o owner entra no console', async ({ page }) => {
  await test.step('owner do master entra (configura o 2FA na primeira vez)', async () => {
    await loginOwner(page);
  });

  await test.step('cadastra o cliente em cortesia', async () => {
    await page.goto('/tenants/new');
    await page.getByLabel('Razão social / nome completo').fill('Cliente E2E Ltda');
    await page.getByLabel('Nome de exibição').fill('Cliente E2E');
    await page.getByLabel('CNPJ ou CPF').fill('11.222.333/0001-81');
    await page.getByLabel('CEP').fill('01310-100');
    await page.getByLabel('Logradouro').fill('Avenida Paulista');
    await page.getByLabel('Número').fill('1000');
    await page.getByLabel('Bairro').fill('Bela Vista');
    await page.getByLabel('Cidade').fill('São Paulo');
    await page.getByLabel('UF').selectOption('SP');
    await page.getByLabel('Nome do responsável').fill(customer.name);
    await page.getByLabel('Email do responsável (recebe o acesso)').fill(customer.email);
    await page.getByLabel('Email financeiro').fill(customer.email);
    await page.getByLabel('Subdomínio').fill(slug);
    await expect(page.getByText('Disponível')).toBeVisible();
    await page.getByLabel('Modo de cobrança').selectOption('courtesy');
    await page.getByLabel('Motivo do modo de cobrança').fill('Teste E2E da Fase 2');
    await page.getByRole('button', { name: 'Criar cliente' }).click();
    await expect(page).toHaveURL(/\/tenants\/[0-9a-f-]{36}$/);
  });

  let tenantUrl = '';
  await test.step('o provisionamento sobe o silo e ativa o cliente', async () => {
    tenantUrl = page.url();
    // A página do cliente se atualiza sozinha enquanto o estado é "Provisionando".
    await expect(page.getByText('Ativo', { exact: true }).first()).toBeVisible({ timeout: 4 * 60_000 });
    await expect(page.getByRole('link', { name: `http://${slug}.localhost` })).toBeVisible();
  });

  const activationUrl = await test.step('o email de boas-vindas chega com o link de ativação', async () => {
    const email = await waitForEmail(customer.email);
    const match = /http:\/\/[a-z0-9-]+\.localhost\/activate#token=[\w-]+/.exec(email.Text);
    expect(match?.[0]).toContain(`http://${slug}.localhost/activate#token=`);
    return match?.[0] ?? '';
  });

  await test.step('o owner do cliente ativa a conta no console do silo', async () => {
    // O Traefik só publica a rota quando o healthcheck do container do engine fica "healthy". Entre as
    // tentativas passa por about:blank: um goto para a mesma URL com #fragmento não recarregaria a página.
    await expect(async () => {
      await page.goto('about:blank');
      await page.goto(activationUrl);
      await expect(page.getByLabel('Nova senha')).toBeVisible({ timeout: 2000 });
    }).toPass({ timeout: 60_000 });
    await page.getByLabel('Nova senha').fill(customer.password);
    await page.getByLabel('Repita a senha').fill(customer.password);
    await page.getByRole('button', { name: 'Ativar e entrar' }).click();
    await expect(page.getByRole('heading', { name: `Olá, ${customer.name}!` })).toBeVisible();
  });

  await test.step('sai e entra de novo com email e senha', async () => {
    await page.getByRole('button', { name: 'Sair' }).click();
    await expect(page.getByRole('heading', { name: 'Entrar no console' })).toBeVisible();
    await page.getByLabel('Email').fill(customer.email);
    await page.getByLabel('Senha').fill(customer.password);
    await page.getByRole('button', { name: 'Entrar' }).click();
    await expect(page.getByRole('heading', { name: `Olá, ${customer.name}!` })).toBeVisible();
    await expect(page.getByText(customer.email)).toBeVisible();
  });

  const siloUrl = `http://${slug}.localhost`;
  const contactEmail = `ana.${slug}@contato-e2e.test`;

  const contactUrl = await test.step('cadastra um contato', async () => {
    await page.getByRole('link', { name: 'Contatos', exact: true }).click();
    await page.getByRole('button', { name: 'Novo contato' }).click();
    await page.getByLabel('Email', { exact: true }).fill(contactEmail);
    await page.getByLabel('Nome', { exact: true }).fill('Ana');
    await page.getByRole('button', { name: 'Criar', exact: true }).click();
    await expect(page.getByRole('heading', { name: new RegExp(contactEmail) })).toBeVisible();
    return page.url();
  });

  await test.step('cria uma lista e inscreve o contato', async () => {
    await page.getByRole('link', { name: 'Listas', exact: true }).click();
    await page.getByRole('button', { name: 'Nova lista' }).click();
    await page.getByLabel('Nome', { exact: true }).fill('Novidades E2E');
    await page.getByRole('button', { name: 'Criar', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Novidades E2E' })).toBeVisible();

    await page.goto(contactUrl);
    await page.getByLabel('Lista', { exact: true }).selectOption({ label: 'Novidades E2E · Confirmação dupla' });
    await page.getByLabel(/Dispensar o email de confirmação/).check();
    await page.getByRole('button', { name: 'Inscrever', exact: true }).click();
    await expect(page.getByText('Pronto. Situação na lista: Inscrito.')).toBeVisible();
  });

  await test.step('importa um CSV pelo worker do silo', async () => {
    await page.getByRole('link', { name: 'Importar CSV' }).click();
    await page.locator('input[type="file"]').setInputFiles({
      name: 'contatos.csv',
      mimeType: 'text/csv',
      buffer: Buffer.from(`email;nome\nbruno.${slug}@contato-e2e.test;Bruno\ncarla.${slug}@contato-e2e.test;Carla\n`),
    });
    await expect(page.getByRole('heading', { name: 'Colunas do arquivo (2 linhas)' })).toBeVisible();
    await page.getByRole('button', { name: 'Importar', exact: true }).click();
    await expect(page.getByText('Concluída')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByText('2 novos · 0 atualizados · 0 ignorados')).toBeVisible();
  });

  const secret = await test.step('gera uma chave de API e lista os contatos com ela', async () => {
    await page.getByRole('link', { name: 'Chaves de API' }).click();
    await page.getByLabel(/^Nome/).fill('Integração E2E');
    await page.getByLabel('Transacionais — Editar').check();
    await page.getByRole('button', { name: 'Gerar chave' }).click();
    const secret = (await page.locator('code').filter({ hasText: /^am_/ }).first().textContent())?.trim() ?? '';
    expect(secret).toMatch(/^am_/);
    const response = await page.request.get(`${siloUrl}/v1/contacts?limit=10`, {
      headers: { authorization: `Bearer ${secret}` },
    });
    expect(response.status()).toBe(200);
    const body = (await response.json()) as { data: { email: string }[] };
    expect(body.data.map((c) => c.email).sort()).toEqual(
      [contactEmail, `bruno.${slug}@contato-e2e.test`, `carla.${slug}@contato-e2e.test`].sort(),
    );
    return secret;
  });

  const sendingDomain = `${slug}.envio-e2e.com.br`;

  await test.step('verifica um domínio de envio (SES fake do master)', async () => {
    await page.getByRole('link', { name: 'Domínios', exact: true }).click();
    await page.getByLabel('Domínio', { exact: true }).fill(sendingDomain);
    await page.getByRole('button', { name: 'Começar' }).click();
    await expect(page.getByText(`_domainkey.${sendingDomain}`).first()).toBeVisible();
    await page.getByRole('button', { name: 'Verificar agora' }).click();
    await expect(page.getByText('Verificado', { exact: true }).first()).toBeVisible();
  });

  await test.step('cadastra um remetente no domínio verificado', async () => {
    await page.getByRole('link', { name: 'Remetentes', exact: true }).click();
    await page.getByLabel('Endereço', { exact: true }).fill('pedidos');
    await page.getByLabel('Nome de exibição').fill('Loja E2E');
    await page.getByRole('button', { name: 'Criar', exact: true }).click();
    await expect(page.getByText(`pedidos@${sendingDomain}`)).toBeVisible();
  });

  await test.step('cria um template transacional com prévia', async () => {
    await page.getByRole('link', { name: 'Templates', exact: true }).click();
    await page.getByRole('button', { name: 'Novo template' }).click();
    await page.getByLabel('Nome', { exact: true }).fill('Pedido confirmado');
    await page.getByLabel('Categoria').selectOption('transactional');
    await page.getByLabel('Assunto', { exact: true }).fill('Pedido {{ data.pedido }} confirmado');
    await expect(page.frameLocator('iframe[title="Prévia"]').getByText('Olá, Maria!')).toBeVisible();
    await page.getByRole('button', { name: 'Salvar nova versão' }).click();
    await expect(page.getByRole('heading', { name: 'Pedido confirmado' })).toBeVisible();
  });

  await test.step('cria a notificação transacional e envia pela API', async () => {
    await page.getByRole('link', { name: 'Transacional', exact: true }).click();
    await page.getByRole('button', { name: 'Nova notificação' }).click();
    await page.getByLabel(/^Chave/).fill('pedido-confirmado');
    await page.getByLabel('Nome', { exact: true }).fill('Pedido confirmado');
    await page.getByRole('button', { name: 'Criar', exact: true }).click();
    await expect(page.getByText('pedido-confirmado', { exact: true })).toBeVisible();

    const send = () =>
      page.request.post(`${siloUrl}/v1/transactional/send`, {
        headers: { authorization: `Bearer ${secret}` },
        data: {
          notification: 'pedido-confirmado',
          contact: { email: contactEmail },
          data: { pedido: '1234' },
          external_id: `pedido-1234-${slug}`,
        },
      });
    const first = await send();
    expect(first.status()).toBe(202);
    const again = await send();
    expect(again.status()).toBe(200);
    expect(((await again.json()) as { duplicate: boolean }).duplicate).toBe(true);

    const email = await waitForEmail(contactEmail, { subject: 'Pedido 1234 confirmado' });
    expect(email.HTML).toContain('Olá, Ana!');

    await page.getByRole('link', { name: 'Mensagens', exact: true }).click();
    await page.getByRole('link', { name: contactEmail }).click();
    await expect(page.getByTestId('message-events').getByText('Aceito pelo provedor')).toBeVisible();
  });

  await test.step('cria uma campanha para a lista e envia, com descadastro em um clique no cabeçalho', async () => {
    await page.getByRole('link', { name: 'Templates', exact: true }).click();
    await page.getByRole('button', { name: 'Novo template' }).click();
    await page.getByLabel('Nome', { exact: true }).fill('Novidades de dezembro');
    await page.getByLabel('Assunto', { exact: true }).fill('Novidades para {{ contact.first_name }}');
    await page.getByRole('button', { name: 'Salvar nova versão' }).click();
    await expect(page.getByRole('heading', { name: 'Novidades de dezembro' })).toBeVisible();

    await page.getByRole('link', { name: 'Campanhas', exact: true }).click();
    await page.getByRole('button', { name: 'Nova campanha' }).click();
    await page.getByLabel('Nome interno').fill('Dezembro E2E');
    await page.getByLabel('Novidades E2E').check();
    await expect(page.getByTestId('audience-estimate')).toHaveText('1 contato inscrito receberá esta campanha.');
    await page.getByLabel('Template', { exact: true }).selectOption({ label: 'Novidades de dezembro' });
    await page.getByRole('button', { name: 'Salvar', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Dezembro E2E' })).toBeVisible();
    await page.getByRole('button', { name: 'Enviar agora' }).click();
    await page.getByRole('button', { name: 'Confirmar envio agora' }).click();

    const email = await waitForEmail(contactEmail, { subject: 'Novidades para Ana' });
    expect(email.HTML).toContain('Cancelar inscrição');
    const headers = await emailHeaders(email.ID);
    expect(headers['List-Unsubscribe-Post']).toEqual(['List-Unsubscribe=One-Click']);
    expect(headers['List-Unsubscribe']?.[0]).toMatch(new RegExp(`^<${siloUrl}/p/descadastro/`));
    await expect(page.getByText('Concluída', { exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('broadcast-funnel')).toContainText('Enviados1');
  });

  await test.step('o suporte do master entra no console com motivo e fica no registro do cliente', async () => {
    await page.goto(tenantUrl);
    await page.getByRole('button', { name: 'Entrar no console como suporte' }).click();
    await page.getByLabel(/Entrar no console como suporte — Motivo/).fill('Ajuda com a importação (E2E)');
    await page.getByRole('button', { name: 'Confirmar' }).click();
    const link = page.getByRole('link', { name: /Abrir o console do cliente/ });
    const href = (await link.getAttribute('href')) ?? '';
    expect(href).toContain(`${siloUrl}/suporte#token=`);
    // No master: o acesso fica no histórico do cliente, com o motivo.
    await expect(page.getByText('Acesso do suporte')).toBeVisible();
    await expect(page.getByText('Ajuda com a importação (E2E)')).toBeVisible();

    const support = await page.context().browser()?.newContext({ locale: 'pt-BR' });
    if (!support) throw new Error('sem navegador');
    const supportPage = await support.newPage();
    await supportPage.goto(href);
    await expect(supportPage.getByText(/Você está no console como suporte da plataforma/)).toBeVisible();
    await supportPage.getByRole('link', { name: 'Registro de atividades' }).click();
    await supportPage.getByRole('button', { name: 'Conta inteira' }).click();
    await expect(supportPage.getByText('support.session_started').first()).toBeVisible();
    await expect(supportPage.getByText(/suporte: .*\(suporte\)/).first()).toBeVisible();
    await support.close();
  });
});
