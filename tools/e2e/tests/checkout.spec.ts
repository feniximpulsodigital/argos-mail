/**
 * Critério de aceite da Fase 3: o dono liga o Asaas (fake local, nunca o real) no painel → um comprador
 * assina pelo site → paga a fatura no "Asaas" → o webhook confirma → o silo é provisionado → a página do
 * pedido leva ao console → o owner do cliente ativa a conta pelo email de boas-vindas.
 */
import { expect, test } from '@playwright/test';
import { waitForEmail } from '../src/mailpit.ts';
import { loginOwner } from '../src/owner.ts';
import { FAKE_ASAAS_KEY, FAKE_ASAAS_URL, SILO_SLUG_PREFIX, SITE_URL } from '../src/settings.ts';

const slug = `${SILO_SLUG_PREFIX}c${Date.now().toString(36)}`;
const buyer = {
  name: 'Compradora E2E',
  email: `${slug}@comprador-e2e.test`,
  password: 'senha-da-compradora-e2e-2026',
};

test('assinatura pelo site: pagamento confirmado provisiona o silo', async ({ page }) => {
  await test.step('dono liga o Asaas e conecta o webhook no painel', async () => {
    await loginOwner(page);
    await page.goto('/settings');
    await page.getByLabel('Chave de API').fill(FAKE_ASAAS_KEY);
    await page.getByRole('button', { name: 'Salvar' }).first().click();
    await expect(page.getByText('Chave cadastrada')).toBeVisible();
    await page.getByRole('button', { name: 'Conectar webhook' }).click();
    await expect(page.getByText(/Conectado \(id /)).toBeVisible();
  });

  await test.step('comprador escolhe o plano no site', async () => {
    await page.goto(`${SITE_URL}/planos/`);
    const card = page.locator('[data-plan="profissional"]');
    await expect(card.getByText('Mais popular')).toBeVisible();
    await card.getByRole('link', { name: 'Assinar o Profissional' }).click();
    await expect(page).toHaveURL(/\/assinar\/\?plano=profissional/);
    await expect(page.locator('#summary-plan')).toHaveText('Profissional');
    await page.getByRole('button', { name: 'Continuar' }).first().click();
  });

  await test.step('preenche os dados da empresa', async () => {
    await page.getByLabel('CNPJ ou CPF').fill('11222333000181');
    await page.getByLabel('Razão social ou nome completo').fill('Compradora E2E Ltda');
    await page.getByLabel('CEP', { exact: true }).fill('01310100');
    await page.getByLabel('Logradouro', { exact: true }).fill('Avenida Paulista');
    await page.getByLabel('Número', { exact: true }).fill('1000');
    await page.getByLabel('Bairro', { exact: true }).fill('Bela Vista');
    await page.getByLabel('Cidade', { exact: true }).fill('São Paulo');
    await page.getByLabel('UF', { exact: true }).selectOption('SP');
    await page.getByLabel('Nome do responsável').fill(buyer.name);
    await page.getByLabel('Email do responsável').fill(buyer.email);
    await page.locator('fieldset[data-step="2"]').getByRole('button', { name: 'Continuar' }).click();
  });

  await test.step('escolhe o subdomínio, aceita os termos e passa no captcha', async () => {
    await page.getByLabel('Subdomínio da conta').fill(slug);
    await expect(page.getByText(`Disponível: ${slug}`)).toBeVisible();
    await page.getByLabel(/Li e aceito os/).check();
    // Chave de teste do Turnstile: o widget passa sozinho e devolve um token de teste.
    await expect(page.locator('#captcha input[name="cf-turnstile-response"]')).toHaveValue(/.+/, { timeout: 30_000 });
    await page.getByRole('button', { name: 'Ir para o pagamento' }).click();
  });

  await test.step('paga a fatura na página do Asaas (fake)', async () => {
    await expect(page).toHaveURL(new RegExp(`^${FAKE_ASAAS_URL}/i/`));
    await expect(page.getByTestId('valor')).toHaveText('R$ 397,00');
    await page.getByRole('button', { name: 'Pagar com PIX (simulado)' }).click();
  });

  await test.step('a página do pedido acompanha o provisionamento', async () => {
    await expect(page).toHaveURL(new RegExp(`^${SITE_URL}/pedido/\\?id=`));
    await expect(page.getByRole('heading', { name: 'Sua conta está pronta!' })).toBeVisible({ timeout: 4 * 60_000 });
  });

  const activationUrl = await test.step('o email de boas-vindas chega com o link de ativação', async () => {
    const email = await waitForEmail(buyer.email, { subject: 'Sua conta no Argos Mail está pronta' });
    const match = /http:\/\/[a-z0-9-]+\.localhost\/activate#token=[\w-]+/.exec(email.Text);
    expect(match?.[0]).toContain(`http://${slug}.localhost/activate#token=`);
    return match?.[0] ?? '';
  });

  await test.step('o owner do cliente ativa a conta no console do silo', async () => {
    await expect(async () => {
      await page.goto('about:blank');
      await page.goto(activationUrl);
      await expect(page.getByLabel('Nova senha')).toBeVisible({ timeout: 2000 });
    }).toPass({ timeout: 60_000 });
    await page.getByLabel('Nova senha').fill(buyer.password);
    await page.getByLabel('Repita a senha').fill(buyer.password);
    await page.getByRole('button', { name: 'Ativar e entrar' }).click();
    await expect(page.getByRole('heading', { name: `Olá, ${buyer.name}!` })).toBeVisible();
  });

  await test.step('o painel mostra o cliente ativo e o pagamento recebido', async () => {
    await page.goto('/tenants');
    await page
      .getByRole('row', { name: new RegExp(slug) })
      .getByRole('link')
      .click();
    await expect(page.getByText('Ativo', { exact: true }).first()).toBeVisible();
    await expect(page.getByText('Profissional').first()).toBeVisible();
  });
});
