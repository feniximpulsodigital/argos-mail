/**
 * Acesso ao console (seção 5.1): email + senha **ou** código mágico por email, 2FA TOTP com 10
 * códigos de recuperação, 2FA obrigatório opcional (definido pelo owner), bloqueio depois de várias
 * tentativas, sessões revogáveis e o acesso do suporte da plataforma (impersonação de uso único).
 *
 * Fluxo: primeiro fator → se o usuário tem 2FA (ou a conta exige) a sessão nasce `pending_2fa` e só
 * vira `active` com o código; o token e o CSRF são trocados nessa hora.
 */
import { randomInt } from 'node:crypto';
import type { Clock } from '@argos/shared/dates';
import { uuidv7 } from '@argos/shared/ids';
import {
  generateRecoveryCodes,
  generateToken,
  generateTotpSecret,
  hashPassword,
  hashToken,
  passwordProblems,
  problems,
  totpUri,
  verifyPassword,
  verifyTotp,
} from '@argos/server-kit';
import { and, desc, eq, gt, isNull } from 'drizzle-orm';
import { recordAudit } from '../access/audit.ts';
import type { UserActor } from '../access/permissions.ts';
import type { Database, DbExecutor } from '../db/client.ts';
import { loginCodes, recoveryCodes, sessions, siloSettings, users, userTokens } from '../db/schema.ts';
import { systemEmails, type SystemMailer } from '../mail/system-mail.ts';
import type { SiloKeys } from '../security/keys.ts';

export const MAX_FAILED_LOGINS = 5;
export const LOCK_MINUTES = 15;
export const PENDING_SESSION_MINUTES = 10;
export const LOGIN_CODE_MINUTES = 10;
export const LOGIN_CODE_MAX_ATTEMPTS = 5;
export const TOTP_ISSUER = 'Argos Mail';

const DUMMY_HASH_PROMISE = hashPassword('senha-que-nao-existe-de-verdade');

export type UserRow = typeof users.$inferSelect;

export interface ConsoleUser {
  id: string;
  email: string;
  name: string;
  role: 'owner' | 'member';
}

export interface Impersonator {
  operator_id: string;
  name: string;
  email: string;
  reason: string;
}

export interface ConsoleSession {
  sessionId: string;
  stage: 'pending_2fa' | 'active';
  csrfToken: string;
  expiresAt: Date;
  totpEnabled: boolean;
  user: ConsoleUser;
  impersonator: Impersonator | null;
}

export interface IssuedConsoleSession {
  token: string;
  expiresAt: Date;
  user: ConsoleUser;
  stage: 'pending_2fa' | 'active';
  /** O que o console pede em seguida. */
  next: 'done' | 'totp_setup' | 'totp_verify';
}

export interface ClientInfo {
  ip: string | null;
  userAgent: string | null;
}

export interface AuthDeps {
  db: Database;
  clock: Clock;
  keys: SiloKeys;
  mailer: SystemMailer;
  sessionTtlHours: number;
}

const normalizeEmail = (email: string) => email.trim().toLowerCase();
const normalizeRecoveryCode = (code: string) => code.replace(/[\s-]/g, '').toLowerCase();
const minutesFrom = (now: Date, minutes: number) => new Date(now.getTime() + minutes * 60_000);

function consoleUser(user: UserRow): ConsoleUser {
  return { id: user.id, email: user.email, name: user.name, role: user.role };
}

/** Ator mínimo para registrar no audit log ações de autenticação (antes de haver sessão). */
function authActor(user: Pick<UserRow, 'id' | 'email' | 'name' | 'role'>, info: ClientInfo): UserActor {
  return {
    kind: 'user',
    userId: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    workspaceId: null,
    permissions: new Set(),
    ip: info.ip,
    impersonator: null,
  };
}

export class AuthService {
  readonly #deps: AuthDeps;

  constructor(deps: AuthDeps) {
    this.#deps = deps;
  }

  async #requireTotpForAll(): Promise<boolean> {
    const row = await this.#deps.db.query.siloSettings.findFirst({ columns: { requireTotp: true } });
    return row?.requireTotp ?? false;
  }

  #assertNotLocked(user: UserRow, now: Date): void {
    if (user.lockedUntil && user.lockedUntil > now) {
      throw problems.tooManyRequests('Muitas tentativas. Aguarde alguns minutos e tente de novo.');
    }
  }

  async #registerFailure(user: UserRow, now: Date): Promise<void> {
    const failed = user.failedLogins + 1;
    await this.#deps.db
      .update(users)
      .set({ failedLogins: failed, lockedUntil: failed >= MAX_FAILED_LOGINS ? minutesFrom(now, LOCK_MINUTES) : null })
      .where(eq(users.id, user.id));
  }

  /** Primeiro fator aceito: sessão ativa ou pendente do 2FA. */
  async #afterFirstFactor(user: UserRow, info: ClientInfo, method: string): Promise<IssuedConsoleSession> {
    const { db, clock } = this.#deps;
    const now = clock.now();
    await db.update(users).set({ failedLogins: 0, lockedUntil: null }).where(eq(users.id, user.id));
    const needsTotp = user.totpEnabledAt !== null || (await this.#requireTotpForAll());
    if (needsTotp) {
      const issued = await this.#createSession(
        db,
        user,
        info,
        'pending_2fa',
        minutesFrom(now, PENDING_SESSION_MINUTES),
      );
      await recordAudit(db, authActor(user, info), { action: 'auth.first_factor_ok', details: { method } });
      return { ...issued, next: user.totpEnabledAt ? 'totp_verify' : 'totp_setup' };
    }
    const issued = await this.#createSession(
      db,
      user,
      info,
      'active',
      minutesFrom(now, this.#deps.sessionTtlHours * 60),
    );
    await recordAudit(db, authActor(user, info), { action: 'auth.login', details: { method } });
    return { ...issued, next: 'done' };
  }

  /** Define a senha pelo link de ativação ou de convite (uso único). */
  async activate(token: string, password: string, info: ClientInfo): Promise<IssuedConsoleSession> {
    const weak = passwordProblems(password);
    if (weak.length > 0) throw problems.unprocessable(weak.join(' '), [{ path: 'password', message: weak.join(' ') }]);
    const { db, clock } = this.#deps;
    const now = clock.now();
    const passwordHash = await hashPassword(password);
    const user = await db.transaction(async (tx) => {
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
      const [updated] = await tx
        .update(users)
        .set({ passwordHash, activatedAt: now })
        .where(and(eq(users.id, consumed.userId), isNull(users.disabledAt)))
        .returning();
      if (!updated) throw problems.unprocessable('Link de ativação inválido ou expirado.');
      return updated;
    });
    await recordAudit(db, authActor(user, info), { action: 'auth.activated' });
    return this.#afterFirstFactor(user, info, 'activation');
  }

  async login(email: string, password: string, info: ClientInfo): Promise<IssuedConsoleSession> {
    const { db, clock } = this.#deps;
    const now = clock.now();
    const user = await db.query.users.findFirst({ where: eq(users.email, normalizeEmail(email)) });
    if (!user?.passwordHash || user.disabledAt) {
      await verifyPassword(password, await DUMMY_HASH_PROMISE);
      throw problems.unauthorized('Email ou senha incorretos.');
    }
    this.#assertNotLocked(user, now);
    if (!(await verifyPassword(password, user.passwordHash))) {
      await this.#registerFailure(user, now);
      await recordAudit(db, authActor(user, info), { action: 'auth.login_failed', allowed: false });
      throw problems.unauthorized('Email ou senha incorretos.');
    }
    return this.#afterFirstFactor(user, info, 'password');
  }

  /** Envia o código mágico. Responde igual exista ou não o email (sem enumeração de usuários). */
  async requestLoginCode(email: string): Promise<void> {
    const { db, clock, mailer } = this.#deps;
    const now = clock.now();
    const user = await db.query.users.findFirst({ where: eq(users.email, normalizeEmail(email)) });
    if (!user?.activatedAt || user.disabledAt) return;
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    await db.transaction(async (tx) => {
      await tx
        .update(loginCodes)
        .set({ usedAt: now })
        .where(and(eq(loginCodes.userId, user.id), isNull(loginCodes.usedAt)));
      await tx.insert(loginCodes).values({
        id: uuidv7(),
        userId: user.id,
        codeHash: hashToken(`${user.id}:${code}`),
        expiresAt: minutesFrom(now, LOGIN_CODE_MINUTES),
      });
    });
    await mailer.send(systemEmails.loginCode(user.email, code, LOGIN_CODE_MINUTES));
  }

  async loginWithCode(email: string, code: string, info: ClientInfo): Promise<IssuedConsoleSession> {
    const { db, clock } = this.#deps;
    const now = clock.now();
    const invalid = () => problems.unauthorized('Código inválido ou expirado.');
    const user = await db.query.users.findFirst({ where: eq(users.email, normalizeEmail(email)) });
    if (!user?.activatedAt || user.disabledAt) throw invalid();
    this.#assertNotLocked(user, now);
    const [current] = await db
      .select()
      .from(loginCodes)
      .where(and(eq(loginCodes.userId, user.id), isNull(loginCodes.usedAt), gt(loginCodes.expiresAt, now)))
      .orderBy(desc(loginCodes.createdAt))
      .limit(1);
    if (!current || current.attempts >= LOGIN_CODE_MAX_ATTEMPTS) throw invalid();
    if (current.codeHash !== hashToken(`${user.id}:${code.trim()}`)) {
      await db
        .update(loginCodes)
        .set({ attempts: current.attempts + 1 })
        .where(eq(loginCodes.id, current.id));
      await this.#registerFailure(user, now);
      await recordAudit(db, authActor(user, info), {
        action: 'auth.login_failed',
        allowed: false,
        details: { method: 'code' },
      });
      throw invalid();
    }
    const [consumed] = await db
      .update(loginCodes)
      .set({ usedAt: now })
      .where(and(eq(loginCodes.id, current.id), isNull(loginCodes.usedAt)))
      .returning({ id: loginCodes.id });
    if (!consumed) throw invalid();
    return this.#afterFirstFactor(user, info, 'code');
  }

  /** Gera (ou regenera) o segredo TOTP de quem ainda não ativou o 2FA. */
  async beginTotpSetup(session: ConsoleSession): Promise<{ secret: string; otpauthUri: string }> {
    if (session.totpEnabled) throw problems.conflict('O 2FA já está ativo para este usuário.');
    const secret = generateTotpSecret();
    await this.#deps.db
      .update(users)
      .set({ totpSecretEnc: this.#deps.keys.secretBox.encrypt(secret) })
      .where(eq(users.id, session.user.id));
    return { secret, otpauthUri: totpUri({ secret, account: session.user.email, issuer: TOTP_ISSUER }) };
  }

  /**
   * Código TOTP (ou de recuperação, se o 2FA já está ativo). Numa sessão pendente, troca por uma sessão
   * ativa; numa sessão ativa, só ativa o 2FA. Na primeira ativação devolve os 10 códigos de recuperação.
   */
  async completeTotp(
    session: ConsoleSession,
    input: { code?: string | undefined; recoveryCode?: string | undefined },
    info: ClientInfo,
  ): Promise<{ issued: IssuedConsoleSession | null; recoveryCodes: string[] | null }> {
    const { db, clock, keys } = this.#deps;
    const now = clock.now();
    const user = await db.query.users.findFirst({ where: eq(users.id, session.user.id) });
    if (!user?.totpSecretEnc || user.disabledAt) throw problems.unprocessable('Configure o 2FA antes de continuar.');
    this.#assertNotLocked(user, now);

    let acceptedStep: number | null = null;
    let usedRecovery = false;
    if (input.code !== undefined) {
      const check = verifyTotp(keys.secretBox.decrypt(user.totpSecretEnc), input.code, {
        at: now,
        lastUsedStep: user.totpLastStep,
      });
      acceptedStep = check?.step ?? null;
    } else if (input.recoveryCode !== undefined && user.totpEnabledAt) {
      usedRecovery = await this.#consumeRecoveryCode(user.id, input.recoveryCode, now);
    }
    if (acceptedStep === null && !usedRecovery) {
      await this.#registerFailure(user, now);
      await recordAudit(db, authActor(user, info), { action: 'auth.second_factor_failed', allowed: false });
      throw problems.unauthorized('Código inválido.');
    }

    const firstActivation = !user.totpEnabledAt;
    const codes = firstActivation ? generateRecoveryCodes() : null;
    const issued = await db.transaction(async (tx) => {
      await tx
        .update(users)
        .set({
          failedLogins: 0,
          lockedUntil: null,
          ...(acceptedStep !== null ? { totpLastStep: acceptedStep } : {}),
          ...(firstActivation ? { totpEnabledAt: now } : {}),
        })
        .where(eq(users.id, user.id));
      if (codes) {
        await tx.delete(recoveryCodes).where(eq(recoveryCodes.userId, user.id));
        await tx
          .insert(recoveryCodes)
          .values(
            codes.map((code) => ({ id: uuidv7(), userId: user.id, codeHash: hashToken(normalizeRecoveryCode(code)) })),
          );
      }
      if (session.stage !== 'pending_2fa') return null;
      await tx.update(sessions).set({ revokedAt: now }).where(eq(sessions.id, session.sessionId));
      const active = await this.#createSession(
        tx,
        user,
        info,
        'active',
        minutesFrom(now, this.#deps.sessionTtlHours * 60),
      );
      return { ...active, next: 'done' as const };
    });
    await recordAudit(db, authActor(user, info), {
      action: firstActivation ? 'auth.totp_enabled' : 'auth.login',
      details: usedRecovery ? { recovery_code: true } : { method: 'totp' },
    });
    return { issued, recoveryCodes: codes };
  }

  /** Desliga o 2FA do próprio usuário (com um código válido), se a conta não exige 2FA. */
  async disableTotp(session: ConsoleSession, code: string, info: ClientInfo): Promise<void> {
    const { db, clock, keys } = this.#deps;
    if (await this.#requireTotpForAll()) throw problems.conflict('A conta exige 2FA de todos os usuários.');
    const user = await db.query.users.findFirst({ where: eq(users.id, session.user.id) });
    if (!user?.totpSecretEnc || !user.totpEnabledAt) throw problems.conflict('O 2FA não está ativo.');
    const check = verifyTotp(keys.secretBox.decrypt(user.totpSecretEnc), code, {
      at: clock.now(),
      lastUsedStep: user.totpLastStep,
    });
    if (!check) throw problems.unauthorized('Código inválido.');
    await db.transaction(async (tx) => {
      await tx
        .update(users)
        .set({ totpSecretEnc: null, totpEnabledAt: null, totpLastStep: check.step })
        .where(eq(users.id, user.id));
      await tx.delete(recoveryCodes).where(eq(recoveryCodes.userId, user.id));
    });
    await recordAudit(db, authActor(user, info), { action: 'auth.totp_disabled' });
  }

  async #consumeRecoveryCode(userId: string, code: string, now: Date): Promise<boolean> {
    const [used] = await this.#deps.db
      .update(recoveryCodes)
      .set({ usedAt: now })
      .where(
        and(
          eq(recoveryCodes.userId, userId),
          eq(recoveryCodes.codeHash, hashToken(normalizeRecoveryCode(code))),
          isNull(recoveryCodes.usedAt),
        ),
      )
      .returning({ id: recoveryCodes.id });
    return used !== undefined;
  }

  /** Entrada do suporte da plataforma (token de uso único gerado pelo master, 15 min). */
  async loginAsSupport(token: string, info: ClientInfo): Promise<IssuedConsoleSession> {
    const { db, clock } = this.#deps;
    const now = clock.now();
    const [consumed] = await db
      .update(userTokens)
      .set({ usedAt: now })
      .where(
        and(
          eq(userTokens.tokenHash, hashToken(token)),
          eq(userTokens.purpose, 'support'),
          isNull(userTokens.usedAt),
          gt(userTokens.expiresAt, now),
        ),
      )
      .returning();
    if (!consumed) throw problems.unauthorized('Link de suporte inválido, expirado ou já usado.');
    const user = await db.query.users.findFirst({ where: eq(users.id, consumed.userId) });
    if (!user || user.disabledAt) throw problems.unauthorized('Link de suporte inválido.');
    const data = consumed.data ?? {};
    const str = (value: unknown, fallback = '') => (typeof value === 'string' ? value : fallback);
    const impersonator: Impersonator = {
      operator_id: str(data['operator_id']),
      name: str(data['name'], 'Suporte'),
      email: str(data['email']),
      reason: str(data['reason']),
    };
    // A sessão de suporte dura no máximo o prazo do próprio token (15 minutos).
    const issued = await this.#createSession(db, user, info, 'active', minutesFrom(now, 15), impersonator);
    await recordAudit(
      db,
      { ...authActor(user, info), impersonator: `${impersonator.name} <${impersonator.email}> (suporte)` },
      { action: 'support.session_started', details: { reason: impersonator.reason, operator: impersonator.email } },
    );
    return { ...issued, next: 'done' };
  }

  /** Gera o token de suporte pedido pelo master (`POST /internal/support-session`). */
  async createSupportToken(input: {
    operator: { id: string; name: string; email: string };
    reason: string;
    ttlSeconds: number;
  }): Promise<{ token: string; expiresAt: Date }> {
    const { db, clock } = this.#deps;
    const owner = await db.query.users.findFirst({ where: and(eq(users.role, 'owner'), isNull(users.disabledAt)) });
    if (!owner) throw problems.conflict('O silo ainda não tem owner.');
    const token = generateToken();
    const expiresAt = new Date(clock.now().getTime() + input.ttlSeconds * 1000);
    await db.insert(userTokens).values({
      id: uuidv7(),
      userId: owner.id,
      purpose: 'support',
      tokenHash: hashToken(token),
      data: {
        operator_id: input.operator.id,
        name: input.operator.name,
        email: input.operator.email,
        reason: input.reason,
      },
      expiresAt,
    });
    return { token, expiresAt };
  }

  async resolve(token: string): Promise<ConsoleSession | null> {
    const { db, clock } = this.#deps;
    const now = clock.now();
    const [row] = await db
      .select({ session: sessions, user: users })
      .from(sessions)
      .innerJoin(users, eq(users.id, sessions.userId))
      .where(and(eq(sessions.tokenHash, hashToken(token)), isNull(sessions.revokedAt), gt(sessions.expiresAt, now)))
      .limit(1);
    if (!row || row.user.disabledAt) return null;
    if (now.getTime() - row.session.lastSeenAt.getTime() > 60_000) {
      await db.update(sessions).set({ lastSeenAt: now }).where(eq(sessions.id, row.session.id));
    }
    return {
      sessionId: row.session.id,
      stage: row.session.stage,
      csrfToken: row.session.csrfToken,
      expiresAt: row.session.expiresAt,
      totpEnabled: row.user.totpEnabledAt !== null,
      user: consoleUser(row.user),
      impersonator: row.session.impersonator ?? null,
    };
  }

  async logout(sessionId: string): Promise<void> {
    await this.#deps.db.update(sessions).set({ revokedAt: this.#deps.clock.now() }).where(eq(sessions.id, sessionId));
  }

  async listSessions(userId: string) {
    const now = this.#deps.clock.now();
    const rows = await this.#deps.db
      .select()
      .from(sessions)
      .where(and(eq(sessions.userId, userId), isNull(sessions.revokedAt), gt(sessions.expiresAt, now)))
      .orderBy(desc(sessions.lastSeenAt));
    return rows.map((s) => ({
      id: s.id,
      ip: s.ip,
      user_agent: s.userAgent,
      created_at: s.createdAt.toISOString(),
      last_seen_at: s.lastSeenAt.toISOString(),
      support: s.impersonator !== null,
    }));
  }

  async revokeSession(userId: string, sessionId: string): Promise<void> {
    await this.#deps.db
      .update(sessions)
      .set({ revokedAt: this.#deps.clock.now() })
      .where(and(eq(sessions.id, sessionId), eq(sessions.userId, userId)));
  }

  /** O owner liga ou desliga o 2FA obrigatório para todos. */
  async setRequireTotp(value: boolean): Promise<void> {
    await this.#deps.db.update(siloSettings).set({ requireTotp: value, updatedAt: this.#deps.clock.now() });
  }

  async requireTotp(): Promise<boolean> {
    return this.#requireTotpForAll();
  }

  async #createSession(
    executor: DbExecutor,
    user: UserRow,
    info: ClientInfo,
    stage: 'pending_2fa' | 'active',
    expiresAt: Date,
    impersonator: Impersonator | null = null,
  ): Promise<Omit<IssuedConsoleSession, 'next'>> {
    const token = generateToken();
    await executor.insert(sessions).values({
      id: uuidv7(),
      userId: user.id,
      tokenHash: hashToken(token),
      csrfToken: generateToken(),
      stage,
      impersonator,
      ip: info.ip,
      userAgent: info.userAgent?.slice(0, 500) ?? null,
      expiresAt,
    });
    return { token, expiresAt, user: consoleUser(user), stage };
  }
}
