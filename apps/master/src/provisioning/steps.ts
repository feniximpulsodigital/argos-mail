/** Passos do provisionamento (seção 3.3, com a assinatura SNS depois do health — risco 1 do plano). */
export const PROVISION_STEPS = [
  'select_server',
  'generate_secrets',
  'aws_resources',
  'create_project',
  'create_database',
  'create_engine',
  'create_domain',
  'wait_healthy',
  'bootstrap',
  'event_subscription',
  'welcome_email',
  'activate',
] as const;

export type ProvisionStep = (typeof PROVISION_STEPS)[number];
