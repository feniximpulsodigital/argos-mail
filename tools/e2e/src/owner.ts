/**
 * Login do owner do master no E2E. Na primeira vez (o banco do E2E é recriado a cada execução) configura
 * o 2FA e guarda o segredo TOTP num arquivo temporário, fora dos artefatos publicados pelo CI.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, type Page } from '@playwright/test';
import { OWNER } from './settings.ts';
import { totpNow } from './totp.ts';

const SECRET_FILE = path.join(tmpdir(), 'argos-e2e-owner-totp-secret');

const STEP_MS = 30_000;

interface Stored {
  secret: string;
  /** Passo TOTP do último código usado: o master recusa o mesmo código duas vezes (anti-replay). */
  usedStep: number;
}

function stored(): Stored | null {
  try {
    return JSON.parse(readFileSync(SECRET_FILE, 'utf8')) as Stored;
  } catch {
    return null;
  }
}

/** Código TOTP ainda não usado nesta execução (espera o próximo passo de 30 s, se preciso). */
async function freshCode(secret: string, usedStep: number): Promise<string> {
  const nextStepAt = (usedStep + 1) * STEP_MS;
  if (Date.now() < nextStepAt) await new Promise((resolve) => setTimeout(resolve, nextStepAt - Date.now() + 200));
  const now = Date.now();
  writeFileSync(SECRET_FILE, JSON.stringify({ secret, usedStep: Math.floor(now / STEP_MS) } satisfies Stored));
  return totpNow(secret, now);
}

export async function loginOwner(page: Page): Promise<void> {
  await page.goto('/');
  await expect(page).toHaveURL(/\/login$/);
  await page.getByLabel('Email').fill(OWNER.email);
  await page.getByLabel('Senha').fill(OWNER.password);
  await page.getByRole('button', { name: 'Continuar' }).click();

  const setup = page.getByRole('heading', { name: 'Configure a verificação em duas etapas' });
  const verify = page.getByRole('heading', { name: 'Verificação em duas etapas', exact: true });
  await expect(setup.or(verify)).toBeVisible();

  if (await setup.isVisible()) {
    const secret = (await page.locator('code').first().textContent())?.trim() ?? '';
    expect(secret).toMatch(/^[A-Z2-7]+=*$/);
    await page.getByLabel('Código').fill(await freshCode(secret, -1));
    await page.getByRole('button', { name: 'Verificar e entrar' }).click();
    await expect(page.getByRole('heading', { name: 'Guarde seus códigos de recuperação' })).toBeVisible();
    await page.getByRole('button', { name: 'Já guardei, continuar' }).click();
  } else {
    const saved = stored();
    if (!saved) throw new Error('2FA do owner já configurado, mas o segredo desta execução não foi guardado.');
    await page.getByLabel('Código').fill(await freshCode(saved.secret, saved.usedStep));
    await page.getByRole('button', { name: 'Verificar e entrar' }).click();
  }
  await expect(page.getByRole('heading', { name: 'Visão geral' })).toBeVisible();
}
