/**
 * Critério de aceite da Fase 2: criar um cliente em cortesia no master → o DockerLocalOrchestrator sobe
 * um silo real → /internal/health verde → bootstrap cria o owner → o owner ativa a conta pelo email de
 * boas-vindas e entra no console do silo.
 */
import { expect, test } from '@playwright/test';
import { waitForEmail } from '../src/mailpit.ts';
import { OWNER, SILO_SLUG_PREFIX } from '../src/settings.ts';
import { totpNow } from '../src/totp.ts';

const slug = `${SILO_SLUG_PREFIX}${Date.now().toString(36)}`;
const customer = {
  name: 'Responsável E2E',
  email: `${slug}@cliente-e2e.test`,
  password: 'senha-do-cliente-e2e-2026',
};

test('cliente em cortesia ganha um silo e o owner entra no console', async ({ page }) => {
  await test.step('owner do master entra e configura o 2FA', async () => {
    await page.goto('/');
    await expect(page).toHaveURL(/\/login$/);
    await page.getByLabel('Email').fill(OWNER.email);
    await page.getByLabel('Senha').fill(OWNER.password);
    await page.getByRole('button', { name: 'Continuar' }).click();

    await expect(page.getByRole('heading', { name: 'Configure a verificação em duas etapas' })).toBeVisible();
    const secret = (await page.locator('code').first().textContent())?.trim() ?? '';
    expect(secret).toMatch(/^[A-Z2-7]+=*$/);
    await page.getByLabel('Código').fill(totpNow(secret));
    await page.getByRole('button', { name: 'Verificar e entrar' }).click();

    await expect(page.getByRole('heading', { name: 'Guarde seus códigos de recuperação' })).toBeVisible();
    await page.getByRole('button', { name: 'Já guardei, continuar' }).click();
    await expect(page.getByRole('heading', { name: 'Visão geral' })).toBeVisible();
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

  await test.step('o provisionamento sobe o silo e ativa o cliente', async () => {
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
    await expect(page.getByText(`Conectado como ${customer.email}`)).toBeVisible();
  });
});
