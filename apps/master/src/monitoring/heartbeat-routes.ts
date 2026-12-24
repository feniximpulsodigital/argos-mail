/**
 * API interna do master chamada pelos engines (`/internal/heartbeat`, `/internal/usage-reports`). A requisição é assinada com o
 * segredo do silo: o `tenant_id` do corpo só serve para achar qual segredo conferir.
 */
import type { Clock } from '@argos/shared/dates';
import {
  heartbeatBodySchema,
  masterInternalRoutes,
  usageReportBodySchema,
  verifyRequest,
  type NonceStore,
} from '@argos/shared/internal-api';
import { problems, type SecretBox } from '@argos/server-kit';
import { eq } from 'drizzle-orm';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Database } from '../db/client.ts';
import { silos, usageDaily } from '../db/schema.ts';
import type { AlertsService } from './alerts.ts';

declare module 'fastify' {
  interface FastifyRequest {
    rawBody?: Buffer;
  }
}

export interface HeartbeatDeps {
  db: Database;
  secretBox: SecretBox;
  nonceStore: NonceStore;
  alerts: AlertsService;
  clock: Clock;
}

export async function registerInternalRoutes(app: FastifyInstance, deps: HeartbeatDeps): Promise<void> {
  await app.register((scope, _options, done) => {
    // Só neste escopo: guarda o corpo bruto, necessário para conferir a assinatura.
    scope.addContentTypeParser('application/json', { parseAs: 'buffer' }, (request, body: Buffer, parsed) => {
      request.rawBody = body;
      try {
        parsed(null, body.length === 0 ? undefined : JSON.parse(body.toString('utf8')));
      } catch {
        parsed(Object.assign(new Error('JSON inválido'), { statusCode: 400 }), undefined);
      }
    });

    /** Confere a assinatura com o segredo do silo indicado no corpo. */
    async function verifiedSilo(request: FastifyRequest, label: string) {
      const tenantId = z.object({ tenant_id: z.uuid() }).safeParse(request.body);
      const silo = tenantId.success
        ? await deps.db.query.silos.findFirst({ where: eq(silos.tenantId, tenantId.data.tenant_id) })
        : undefined;
      // Mesma resposta para silo desconhecido e assinatura errada: não revela quais tenants existem.
      if (!silo) throw problems.unauthorized('Assinatura inválida.');
      const verification = await verifyRequest(
        { method: request.method, pathWithQuery: request.url, body: request.rawBody, headers: request.headers },
        {
          secrets: [deps.secretBox.decrypt(silo.internalSecretEnc)],
          nonceStore: deps.nonceStore,
          now: deps.clock.now(),
        },
      );
      if (!verification.ok) {
        request.log.warn({ reason: verification.reason, tenant_id: silo.tenantId }, `${label} recusado`);
        throw problems.unauthorized('Assinatura inválida.');
      }
      return silo;
    }

    scope.post(masterInternalRoutes.heartbeat.path, async (request) => {
      const silo = await verifiedSilo(request, 'heartbeat');
      const body = heartbeatBodySchema.parse(request.body);
      await deps.db
        .update(silos)
        .set({ lastHeartbeatAt: deps.clock.now(), engineVersion: body.version })
        .where(eq(silos.tenantId, silo.tenantId));
      await deps.alerts.resolveKey(`heartbeat_missing:${silo.tenantId}`);
      return { ok: true as const };
    });

    // Uso diário do engine (excedente, margem, checagem de downgrade). Reenvio do mesmo dia substitui.
    scope.post(masterInternalRoutes.usageReport.path, async (request) => {
      const silo = await verifiedSilo(request, 'relatório de uso');
      const { usage } = usageReportBodySchema.parse(request.body);
      const values = {
        emailsSent: usage.emails_sent,
        contactsTotal: usage.contacts_total,
        workspaces: usage.workspaces,
        members: usage.members,
        bounces: usage.bounces,
        complaints: usage.complaints,
        aiAssistantRequests: usage.ai_assistant_requests,
        mcpToolCalls: usage.mcp_tool_calls,
        receivedAt: deps.clock.now(),
      };
      await deps.db
        .insert(usageDaily)
        .values({ tenantId: silo.tenantId, date: usage.date, ...values })
        .onConflictDoUpdate({ target: [usageDaily.tenantId, usageDaily.date], set: values });
      return { ok: true as const };
    });
    done();
  });
}
