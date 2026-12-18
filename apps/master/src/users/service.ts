import type { Clock } from '@argos/shared/dates';
import { uuidv7 } from '@argos/shared/ids';
import { hashPassword, passwordProblems, problems } from '@argos/server-kit';
import { asc, eq } from 'drizzle-orm';
import { recordAudit, requirePermission } from '../audit/service.ts';
import type { Actor, UserRole } from '../auth/permissions.ts';
import type { Database } from '../db/client.ts';
import { sessions, users } from '../db/schema.ts';

export interface NewUser {
  email: string;
  name: string;
  role: UserRole;
  password: string;
}

export class UsersService {
  readonly #db: Database;
  readonly #clock: Clock;

  constructor(db: Database, clock: Clock) {
    this.#db = db;
    this.#clock = clock;
  }

  /** Todos os papéis podem ver a equipe. */
  async list() {
    return this.#db
      .select({
        id: users.id,
        email: users.email,
        name: users.name,
        role: users.role,
        totpEnabledAt: users.totpEnabledAt,
        disabledAt: users.disabledAt,
        createdAt: users.createdAt,
      })
      .from(users)
      .orderBy(asc(users.createdAt));
  }

  /** Cria um usuário. O 2FA é configurado no primeiro login (sem ele, não há sessão ativa). */
  async create(actor: Actor, input: NewUser): Promise<{ id: string }> {
    const email = input.email.trim().toLowerCase();
    await requirePermission(this.#db, actor, 'users.manage', { action: 'users.create', details: { email } });
    const weak = passwordProblems(input.password);
    if (weak.length > 0) throw problems.unprocessable(weak.join(' '));

    const id = uuidv7();
    const inserted = await this.#db
      .insert(users)
      .values({
        id,
        email,
        name: input.name.trim(),
        role: input.role,
        passwordHash: await hashPassword(input.password),
      })
      .onConflictDoNothing({ target: users.email })
      .returning({ id: users.id });
    if (inserted.length === 0) throw problems.conflict('Já existe um usuário com este email.');
    await recordAudit(this.#db, actor, {
      action: 'users.create',
      targetType: 'user',
      targetId: id,
      details: { email, role: input.role },
    });
    return { id };
  }

  /** Desativa um usuário e derruba as sessões dele. Ninguém desativa a si mesmo. */
  async disable(actor: Actor, userId: string): Promise<void> {
    await requirePermission(this.#db, actor, 'users.manage', {
      action: 'users.disable',
      targetType: 'user',
      targetId: userId,
    });
    if (actor.kind === 'user' && actor.userId === userId)
      throw problems.conflict('Você não pode desativar a si mesmo.');
    const now = this.#clock.now();
    await this.#db.transaction(async (tx) => {
      const updated = await tx
        .update(users)
        .set({ disabledAt: now })
        .where(eq(users.id, userId))
        .returning({ id: users.id });
      if (updated.length === 0) throw problems.notFound('Usuário não encontrado.');
      await tx.update(sessions).set({ revokedAt: now }).where(eq(sessions.userId, userId));
      await recordAudit(tx, actor, { action: 'users.disable', targetType: 'user', targetId: userId });
    });
  }

  async count(): Promise<number> {
    return this.#db.$count(users);
  }
}
