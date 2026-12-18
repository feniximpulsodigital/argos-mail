/**
 * Cria um usuário do master pela linha de comando (o primeiro owner não tem quem o convide).
 *
 *   pnpm --filter @argos/master user:create -- --email voce@empresa.com --name "Seu Nome" [--role owner]
 *
 * A senha vem da variável ARGOS_NEW_USER_PASSWORD; sem ela, uma senha forte é gerada e mostrada uma
 * única vez. O 2FA é configurado no primeiro login.
 */
import { parseArgs } from 'node:util';
import { createPool, generateToken } from '@argos/server-kit';
import { systemClock } from '@argos/shared/dates';
import { z } from 'zod';
import { systemActor, USER_ROLES } from '../auth/permissions.ts';
import { createDatabase, migrateMaster } from '../db/client.ts';
import { UsersService } from './service.ts';

const { values } = parseArgs({
  options: { email: { type: 'string' }, name: { type: 'string' }, role: { type: 'string', default: 'owner' } },
});

const input = z
  .object({ email: z.email(), name: z.string().min(1), role: z.enum(USER_ROLES) })
  .parse({ email: values.email, name: values.name, role: values.role });

const databaseUrl = process.env['DATABASE_URL'];
if (!databaseUrl) throw new Error('Defina DATABASE_URL (veja apps/master/.env.example).');

const pool = createPool(databaseUrl, 2, 'argos-master-cli');
try {
  await migrateMaster(pool);
  const generated = process.env['ARGOS_NEW_USER_PASSWORD'] === undefined;
  const password = process.env['ARGOS_NEW_USER_PASSWORD'] ?? generateToken(18);
  const service = new UsersService(createDatabase(pool), systemClock);
  const { id } = await service.create(systemActor('cli'), { ...input, password });
  process.stdout.write(`Usuário criado: ${input.email} (${input.role}, id ${id}).\n`);
  if (generated) process.stdout.write(`Senha gerada (anote agora, ela não será mostrada de novo): ${password}\n`);
  process.stdout.write('No primeiro login o painel pede a configuração do 2FA.\n');
} finally {
  await pool.end();
}
