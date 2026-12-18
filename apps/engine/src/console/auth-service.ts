/**
 * Acesso ao console do cliente, versão mínima da Fase 2: ativação da conta do owner (link do email
 * de boas-vindas), login com email e senha, sessão por cookie e logout. 2FA, convites, papéis
 * granulares e recuperação de senha entram na Fase 4.
 */
import type { Clock } from '@argos/shared/dates';
import { uuidv7 } from '@argos/shared/ids';
import { generateToken, hashPassword, hashToken, passwordProblems, problems, verifyPassword } from '@argos/server-kit';
import { and, eq, gt, isNull } from 'drizzle-orm';
import type { Database } from '../db/client.ts';
import { sessions, users, userTokens } from '../db/schema.ts';

const DUMMY_HASH_PROMISE = hashPassword('senha-que-nao-existe-de-verdade');

export interface ConsoleUser {
  id: string;
  email: string;
  name: string;
  role: 'owner' | 'member';
}

export interface ConsoleSession {
  sessionId: string;
  csrfToken: string;
  expiresAt: Date;
  user: ConsoleUser;
}

export interface IssuedConsoleSession {
  token: string;
  expiresAt: Date;
  user: ConsoleUser;
}

export interface ClientInfo {
  ip: string | null;
  userAgent: string | null;
}

export class ConsoleAuthService {
  readonly #db: Database;
  readonly #clock: Clock;
  readonly #ttlHours: number;

  constructor(db: Database, clock: Clock, sessionTtlHours: number) {
    this.#db = db;
    this.#clock = clock;
    this.#ttlHours = sessionTtlHours;
  }

  /** Define a senha pelo link de ativação (uso único) e já abre a sessão. */
  async activate(token: string, password: string, info: ClientInfo): Promise<IssuedConsoleSession> {
    const weak = passwordProblems(password);
    if (weak.length > 0) throw problems.unprocessable(weak.join(' '), [{ path: 'password', message: weak.join(' ') }]);
    const now = this.#clock.now();
    const passwordHash = await hashPassword(password);

    return this.#db.transaction(async (tx) => {
      const [consumed] = await tx
        .update(userTokens)
        .set({ usedAt: now })
        .where(
          and(
            eq(userTokens.tokenHash, hashToken(token)),
            eq(userTokens.purpose, 'activation'),
            isNull(userTokens.usedAt),
            gt(userTokens.expiresAt, now),
          ),
        )
        .returning({ userId: userTokens.userId });
      if (!consumed) throw problems.unprocessable('Link de ativação inválido ou expirado.');
      const [user] = await tx
        .update(users)
        .set({ passwordHash, activatedAt: now })
        .where(and(eq(users.id, consumed.userId), isNull(users.disabledAt)))
        .returning();
      if (!user) throw problems.unprocessable('Link de ativação inválido ou expirado.');
      return this.#createSession(tx, user, info);
    });
  }

  async login(email: string, password: string, info: ClientInfo): Promise<IssuedConsoleSession> {
    const user = await this.#db.query.users.findFirst({ where: eq(users.email, email.trim().toLowerCase()) });
    if (!user?.passwordHash || user.disabledAt) {
      await verifyPassword(password, await DUMMY_HASH_PROMISE);
      throw problems.unauthorized('Email ou senha incorretos.');
    }
    if (!(await verifyPassword(password, user.passwordHash))) throw problems.unauthorized('Email ou senha incorretos.');
    return this.#createSession(this.#db, user, info);
  }

  async resolve(token: string): Promise<ConsoleSession | null> {
    const now = this.#clock.now();
    const [row] = await this.#db
      .select({ session: sessions, user: users })
      .from(sessions)
      .innerJoin(users, eq(users.id, sessions.userId))
      .where(and(eq(sessions.tokenHash, hashToken(token)), isNull(sessions.revokedAt), gt(sessions.expiresAt, now)))
      .limit(1);
    if (!row || row.user.disabledAt) return null;
    if (now.getTime() - row.session.lastSeenAt.getTime() > 60_000) {
      await this.#db.update(sessions).set({ lastSeenAt: now }).where(eq(sessions.id, row.session.id));
    }
    return {
      sessionId: row.session.id,
      csrfToken: row.session.csrfToken,
      expiresAt: row.session.expiresAt,
      user: { id: row.user.id, email: row.user.email, name: row.user.name, role: row.user.role },
    };
  }

  async logout(sessionId: string): Promise<void> {
    await this.#db.update(sessions).set({ revokedAt: this.#clock.now() }).where(eq(sessions.id, sessionId));
  }

  async #createSession(
    executor: Pick<Database, 'insert'>,
    user: typeof users.$inferSelect,
    info: ClientInfo,
  ): Promise<IssuedConsoleSession> {
    const token = generateToken();
    const expiresAt = new Date(this.#clock.now().getTime() + this.#ttlHours * 3_600_000);
    await executor.insert(sessions).values({
      id: uuidv7(),
      userId: user.id,
      tokenHash: hashToken(token),
      csrfToken: generateToken(),
      ip: info.ip,
      userAgent: info.userAgent?.slice(0, 500) ?? null,
      expiresAt,
    });
    return { token, expiresAt, user: { id: user.id, email: user.email, name: user.name, role: user.role } };
  }
}
