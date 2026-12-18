/**
 * Recursos AWS por cliente (seção 3.8): tenant do SES, configuration set, tópico SNS e credencial
 * IAM do silo. Nesta fase só existe o adaptador fake; o real (AWS SDK v3) entra na Fase 5, depois de
 * conferir a documentação atual da AWS.
 */
export interface TenantAwsResources {
  sesTenantName: string;
  configurationSetName: string;
  snsTopicArn: string | null;
  /** Credencial do silo; o adaptador real devolve chaves que o master cifra antes de guardar. */
  credentials: { accessKeyId: string; secretAccessKey: string } | null;
}

export interface AwsProvisioner {
  readonly fake: boolean;
  ensureTenantResources(slug: string): Promise<TenantAwsResources>;
  /** Assina o tópico SNS no endpoint do engine (depois do health; risco 1 do plano). */
  ensureEventSubscription(slug: string, endpointUrl: string): Promise<void>;
  deleteTenantResources(slug: string): Promise<void>;
}

/** Não chama a AWS: devolve nomes determinísticos (idempotente) e registra as chamadas. */
export class FakeAwsProvisioner implements AwsProvisioner {
  readonly fake = true;
  readonly calls: string[] = [];

  ensureTenantResources(slug: string): Promise<TenantAwsResources> {
    this.calls.push(`ensure:${slug}`);
    return Promise.resolve({
      sesTenantName: `argos-${slug}`,
      configurationSetName: `argos-${slug}`,
      snsTopicArn: null,
      credentials: null,
    });
  }

  ensureEventSubscription(slug: string, endpointUrl: string): Promise<void> {
    this.calls.push(`subscribe:${slug}:${endpointUrl}`);
    return Promise.resolve();
  }

  deleteTenantResources(slug: string): Promise<void> {
    this.calls.push(`delete:${slug}`);
    return Promise.resolve();
  }
}
