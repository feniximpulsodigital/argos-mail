/** Heartbeat passivo para o master (seção 3.4): sem ele por 3 minutos, o master abre um alerta. */
import { callInternal, masterInternalRoutes, okResponseSchema } from '@argos/shared/internal-api';

export interface HeartbeatOptions {
  masterUrl: string;
  secret: string;
  tenantId: string;
  version: string;
  intervalMs: number;
  checkHealthy: () => Promise<boolean>;
  onError: (error: unknown) => void;
}

export async function sendHeartbeat(options: Omit<HeartbeatOptions, 'intervalMs' | 'onError'>): Promise<void> {
  const healthy = await options.checkHealthy();
  await callInternal({
    baseUrl: options.masterUrl,
    secret: options.secret,
    method: masterInternalRoutes.heartbeat.method,
    path: masterInternalRoutes.heartbeat.path,
    body: {
      tenant_id: options.tenantId,
      version: options.version,
      sent_at: new Date().toISOString(),
      status: healthy ? 'ok' : 'degraded',
    },
    response: okResponseSchema,
    timeoutMs: 10_000,
  });
}

/** Envia um heartbeat agora e depois a cada intervalo. Devolve a função que para o envio. */
export function startHeartbeat(options: HeartbeatOptions): () => void {
  const beat = () => {
    sendHeartbeat(options).catch(options.onError);
  };
  beat();
  const timer = setInterval(beat, options.intervalMs);
  timer.unref();
  return () => {
    clearInterval(timer);
  };
}
