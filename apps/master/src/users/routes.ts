import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { USER_ROLES } from '../auth/permissions.ts';
import { requireActor } from '../http/session.ts';
import type { UsersService } from './service.ts';

const createUserSchema = z.object({
  email: z.email(),
  name: z.string().trim().min(1).max(120),
  role: z.enum(USER_ROLES),
  password: z.string().min(1).max(256),
});

export function registerUserRoutes(app: FastifyInstance, service: UsersService): void {
  app.get('/api/users', async (request) => {
    requireActor(request);
    const rows = await service.list();
    return {
      data: rows.map((row) => ({
        id: row.id,
        email: row.email,
        name: row.name,
        role: row.role,
        totp_enabled: row.totpEnabledAt !== null,
        disabled: row.disabledAt !== null,
        created_at: row.createdAt.toISOString(),
      })),
    };
  });

  app.post('/api/users', async (request, reply) => {
    const { actor } = requireActor(request);
    const created = await service.create(actor, createUserSchema.parse(request.body));
    return reply.status(201).send(created);
  });

  app.post('/api/users/:id/disable', async (request, reply) => {
    const { actor } = requireActor(request);
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    await service.disable(actor, id);
    return reply.status(204).send();
  });
}
