/**
 * Checkout em 3 etapas: plano e ciclo → dados da empresa (CEP preenche o endereço) → subdomínio,
 * termos e captcha (Cloudflare Turnstile). No fim, guarda o token do pedido e leva ao pagamento no
 * Asaas (ou direto à página do pedido, quando o plano tem teste grátis).
 */
import { api, ApiError, saveOrderToken, type BillingCycle, type PublicPlan } from '../lib/api.ts';
import {
  buildCheckoutPayload,
  documentError,
  formatPostalCode,
  onlyDigits,
  prettyDocument,
  priceLabel,
  slugProblem,
  suggestSlug,
  validateCompany,
  yearlySavingsPercent,
  type CompanyValues,
  type FieldErrors,
} from '../lib/checkout.ts';
import { byId, byIdOf, h } from './dom.ts';

interface Turnstile {
  render(container: HTMLElement, options: Record<string, unknown>): string;
  reset(widgetId?: string): void;
}

declare global {
  interface Window {
    turnstile?: Turnstile;
  }
}

const COMPANY_FIELDS: (keyof CompanyValues)[] = [
  'document',
  'legal_name',
  'display_name',
  'municipal_registration',
  'postal_code',
  'street',
  'number',
  'complement',
  'district',
  'city',
  'state',
  'contact_name',
  'contact_email',
  'billing_email',
  'phone',
];

const form = byIdOf('checkout', HTMLFormElement);
const formError = byId('form-error');
let plans: PublicPlan[] = [];
let captchaToken = '';
let captchaWidget: string | undefined;
let slugStatus: { slug: string; available: boolean } | null = null;
let slugTimer: ReturnType<typeof setTimeout> | undefined;

function input(name: string): HTMLInputElement | HTMLSelectElement {
  const element = form.elements.namedItem(name);
  if (!(element instanceof HTMLInputElement || element instanceof HTMLSelectElement)) {
    throw new Error(`campo ${name} não encontrado`);
  }
  return element;
}

function setError(name: string, message: string | undefined): void {
  const box = document.getElementById(`err-${name}`);
  if (box) {
    box.textContent = message ?? '';
    box.hidden = !message;
  }
  const field = form.elements.namedItem(name);
  if (field instanceof HTMLInputElement || field instanceof HTMLSelectElement) {
    if (message) field.setAttribute('aria-invalid', 'true');
    else field.removeAttribute('aria-invalid');
  }
}

function showErrors(errors: FieldErrors, names: readonly string[]): boolean {
  for (const name of names) setError(name, errors[name as keyof FieldErrors]);
  const first = names.find((name) => errors[name as keyof FieldErrors]);
  if (first) document.getElementById(first)?.focus();
  return !first;
}

function selectedPlan(): PublicPlan | undefined {
  const checked = form.querySelector<HTMLInputElement>('input[name="plan"]:checked');
  return plans.find((plan) => plan.id === checked?.value);
}

function selectedCycle(): BillingCycle {
  return form.querySelector<HTMLInputElement>('input[name="cycle"]:checked')?.value === 'yearly' ? 'yearly' : 'monthly';
}

function companyValues(): CompanyValues {
  const values = {} as CompanyValues;
  for (const name of COMPANY_FIELDS) values[name] = input(name).value;
  return values;
}

function updateSummary(): void {
  const plan = selectedPlan();
  const cycle = selectedCycle();
  byId('summary-plan').textContent = plan?.name ?? '—';
  byId('summary-cycle').textContent = cycle === 'yearly' ? 'Anual' : 'Mensal';
  byId('summary-price').textContent = plan ? priceLabel(plan, cycle) : '—';
  const trial = byId('summary-trial');
  trial.hidden = !plan || plan.trial_days === 0;
  if (plan && plan.trial_days > 0) {
    trial.textContent = `${String(plan.trial_days)} dias de teste grátis: a primeira cobrança vence no fim do teste.`;
  }
  const savings = plan ? yearlySavingsPercent(plan) : 0;
  byId('yearly-savings').textContent =
    savings > 0 ? `Economize ${String(savings)}% em relação ao mensal.` : 'Pague uma vez por ano.';
}

function goTo(step: number): void {
  for (const fieldset of form.querySelectorAll<HTMLFieldSetElement>('fieldset[data-step]')) {
    fieldset.hidden = fieldset.dataset.step !== String(step);
  }
  for (const label of document.querySelectorAll<HTMLElement>('[data-step-label]')) {
    if (label.dataset.stepLabel === String(step)) label.setAttribute('aria-current', 'step');
    else label.removeAttribute('aria-current');
  }
  formError.hidden = true;
  if (step === 3) {
    const slug = input('slug');
    if (!slug.value) {
      const values = companyValues();
      slug.value = suggestSlug(values.display_name || values.legal_name);
    }
    if (slug.value) scheduleSlugCheck(0);
    mountCaptcha();
  }
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function validateStep(step: number): boolean {
  if (step === 1) {
    const ok = Boolean(selectedPlan());
    setError('plan', ok ? undefined : 'Escolha um plano.');
    return ok;
  }
  if (step === 2) return showErrors(validateCompany(companyValues()), COMPANY_FIELDS);
  return true;
}

// ---------------------------------------------------------------------------------------------
// Etapa 1: planos

async function loadPlans(): Promise<void> {
  const container = byId('plan-options');
  try {
    plans = await api.plans();
  } catch {
    container.replaceChildren(
      h('p', { class: 'notice error' }, 'Não conseguimos carregar os planos agora. Atualize a página em instantes.'),
    );
    return;
  }
  const params = new URLSearchParams(location.search);
  const wanted = params.get('plano');
  const initial = plans.find((plan) => plan.slug === wanted) ?? plans.find((plan) => plan.highlighted) ?? plans[0];
  container.replaceChildren(
    ...plans.map((plan) =>
      h(
        'label',
        { class: 'choice' },
        h('input', { type: 'radio', name: 'plan', value: plan.id, checked: plan.id === initial?.id }),
        h(
          'span',
          {},
          h('strong', {}, plan.name),
          h('span', { class: 'muted' }, `${priceLabel(plan, 'monthly')} ou ${priceLabel(plan, 'yearly')}`),
        ),
      ),
    ),
  );
  if (params.get('ciclo') === 'yearly') {
    const yearly = form.querySelector<HTMLInputElement>('input[name="cycle"][value="yearly"]');
    if (yearly) yearly.checked = true;
  }
  updateSummary();
}

// ---------------------------------------------------------------------------------------------
// Etapa 2: documento e CEP

input('document').addEventListener('blur', () => {
  const field = input('document');
  if (!field.value.trim()) return;
  field.value = prettyDocument(field.value);
  setError('document', documentError(field.value));
});

input('postal_code').addEventListener('input', () => {
  const field = input('postal_code');
  field.value = formatPostalCode(field.value);
  if (onlyDigits(field.value).length === 8) void lookupPostalCode(field.value);
});

let lastPostalCode = '';
async function lookupPostalCode(value: string): Promise<void> {
  const cep = onlyDigits(value);
  if (cep === lastPostalCode) return;
  lastPostalCode = cep;
  try {
    const address = await api.postalCode(cep);
    setError('postal_code', undefined);
    const fill = (name: string, text: string) => {
      const field = input(name);
      if (text) {
        field.value = text;
        setError(name, undefined);
      }
    };
    fill('street', address.street);
    fill('district', address.district);
    fill('city', address.city);
    fill('state', address.state);
    input(address.street ? 'number' : 'street').focus();
  } catch (error) {
    setError(
      'postal_code',
      error instanceof ApiError && error.status === 404
        ? 'CEP não encontrado. Confira ou preencha o endereço.'
        : 'Não conseguimos consultar o CEP. Preencha o endereço.',
    );
  }
}

// ---------------------------------------------------------------------------------------------
// Etapa 3: subdomínio e captcha

function scheduleSlugCheck(delay = 400): void {
  clearTimeout(slugTimer);
  slugTimer = setTimeout(() => void checkSlug(), delay);
}

async function checkSlug(): Promise<boolean> {
  const value = input('slug').value.trim().toLowerCase();
  const ok = byId('ok-slug');
  ok.hidden = true;
  const local = slugProblem(value);
  if (local) {
    setError('slug', local);
    slugStatus = { slug: value, available: false };
    return false;
  }
  try {
    const result = await api.slugAvailability(value);
    if (input('slug').value.trim().toLowerCase() !== value) return false; // já mudou
    slugStatus = { slug: value, available: result.available };
    if (result.available) {
      setError('slug', undefined);
      ok.textContent = `Disponível: ${value}`;
      ok.hidden = false;
    } else {
      setError('slug', result.reason);
    }
    return result.available;
  } catch {
    setError('slug', 'Não conseguimos verificar agora. Tente de novo em instantes.');
    return false;
  }
}

input('slug').addEventListener('input', () => {
  const field = input('slug');
  field.value = field.value.toLowerCase().replace(/\s+/g, '-');
  slugStatus = null;
  scheduleSlugCheck();
});

function mountCaptcha(): void {
  if (captchaWidget !== undefined) return;
  const render = () => {
    if (!window.turnstile || captchaWidget !== undefined) return;
    captchaWidget = window.turnstile.render(byId('captcha'), {
      sitekey: form.dataset.turnstileSiteKey,
      language: 'pt-br',
      callback: (token: string) => {
        captchaToken = token;
        setError('captcha', undefined);
      },
      'expired-callback': () => {
        captchaToken = '';
      },
      'error-callback': () => {
        captchaToken = '';
        setError('captcha', 'A verificação anti-robô falhou. Atualize a página e tente de novo.');
      },
    });
  };
  if (window.turnstile) {
    render();
    return;
  }
  const script = document.createElement('script');
  script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
  script.async = true;
  script.addEventListener('load', render);
  script.addEventListener('error', () => {
    setError('captcha', 'Não conseguimos carregar a verificação anti-robô. Verifique a conexão e atualize a página.');
  });
  document.head.append(script);
}

function resetCaptcha(): void {
  captchaToken = '';
  if (captchaWidget !== undefined) window.turnstile?.reset(captchaWidget);
}

// ---------------------------------------------------------------------------------------------
// Navegação e envio

for (const button of form.querySelectorAll<HTMLButtonElement>('[data-next]')) {
  button.addEventListener('click', () => {
    const next = Number(button.dataset.next);
    if (validateStep(next - 1)) goTo(next);
  });
}
for (const button of form.querySelectorAll<HTMLButtonElement>('[data-back]')) {
  button.addEventListener('click', () => {
    goTo(Number(button.dataset.back));
  });
}
form.addEventListener('change', (event) => {
  if (event.target instanceof HTMLInputElement && (event.target.name === 'plan' || event.target.name === 'cycle')) {
    updateSummary();
  }
});

const STEP_OF_FIELD: Record<string, number> = {
  plan_id: 1,
  billing_cycle: 1,
  slug: 3,
  accept_terms: 3,
  captcha_token: 3,
};

function stepOf(path: string): number {
  const name = path.replace(/^address\./, '');
  return STEP_OF_FIELD[name] ?? 2;
}

form.addEventListener('submit', (event) => {
  event.preventDefault();
  void submit();
});

async function submit(): Promise<void> {
  const submitButton = byIdOf('submit', HTMLButtonElement);
  formError.hidden = true;
  for (const step of [1, 2]) {
    if (!validateStep(step)) {
      goTo(step);
      validateStep(step);
      return;
    }
  }
  const slug = input('slug').value.trim().toLowerCase();
  const slugOk = slugStatus?.slug === slug ? slugStatus.available : await checkSlug();
  const accepted = (input('accept_terms') as HTMLInputElement).checked;
  setError('accept_terms', accepted ? undefined : 'É preciso aceitar os termos para continuar.');
  setError('captcha', captchaToken ? undefined : 'Conclua a verificação anti-robô.');
  if (!slugOk || !accepted || !captchaToken) return;
  const plan = selectedPlan();
  if (!plan) return;

  submitButton.disabled = true;
  submitButton.textContent = 'Criando seu pedido…';
  try {
    const result = await api.checkout(
      buildCheckoutPayload({
        planId: plan.id,
        cycle: selectedCycle(),
        slug,
        company: companyValues(),
        acceptTerms: accepted,
        captchaToken,
      }),
    );
    saveOrderToken(result.order_id, result.order_token);
    const orderPage = `/pedido/?id=${encodeURIComponent(result.order_id)}`;
    location.assign(result.trial_days > 0 || !result.payment_url ? orderPage : result.payment_url);
  } catch (error) {
    resetCaptcha();
    submitButton.disabled = false;
    submitButton.textContent = 'Ir para o pagamento';
    if (error instanceof ApiError && error.fields.length > 0) {
      const first = error.fields[0];
      const step = first ? stepOf(first.path) : 3;
      goTo(step);
      for (const field of error.fields) setError(field.path.replace(/^address\./, ''), field.message);
      formError.textContent = error.message;
      formError.hidden = false;
      return;
    }
    formError.textContent =
      error instanceof ApiError ? error.message : 'Não foi possível concluir agora. Tente de novo em instantes.';
    formError.hidden = false;
  }
}

void loadPlans();
