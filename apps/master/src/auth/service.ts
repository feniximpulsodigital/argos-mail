/**
 * Autenticação do Painel Master (seção 3.1, ADR-0012): email + senha (argon2id) e 2FA TOTP
 * obrigatório. Uma sessão nasce em `pending_2fa` e só vira `active` depois do segundo fator; nenhuma
 * rota do painel aceita sessão pendente.
 */
import type { Clock } from '@argos/shared/dates';
import { uuidv7 } from '@argos/shared/ids';
import {
  generateRecoveryCodes,
  generateToken,
  generateTotpSecret,
  hashPassword,
  hashToken,
  problems,
  totpUri,
  verifyPassword,
  verifyTotp,
  type SecretBox,
} from '@argos/server-kit';
import { and, desc, eq, gt, isNull } from 'drizzle-orm';
import { recordAudit } from '../audit/service.ts';
import type { Database } from '../db/client.ts';
import { recoveryCodes, sessions, users } from '../db/schema.ts';
import type { Actor, UserRole } from './permissions.ts';

export const MAX_FAILED_LOGINS = 5;
export const LOCK_MINUTES = 15;
export const PENDING_SESSION_MINUTES = 10;
export const TOTP_ISSUER = 'Argos Mail Master';

/** Hash fixo usado quando o email não existe, para a resposta levar o mesmo tempo. */
const DUMMY_HASH_PROMISE = hashPassword('senha-que-nao-existe-de-verdade');

export interface AuthDeps {
  db: Database;
  secretBox: SecretBox;
  clock: Clock;
  sessionTtlHours: number;
}

export interface RequestInfo {
  ip: string | null;
  userAgent: string | null;
}

export interface SessionUser {
  id: string;
  email: string;
  name: string;
  role: UserRole;
}

export interface ResolvedSession {
  sessionId: string;
  stage: 'pending_2fa' | 'active';
  csrfToken: string;
  user: SessionUser;
  totpEnabled: boolean;
  expiresAt: Date;
}

export interface IssuedSession {
  token: string;
  csrfToken: string;
  expiresAt: Date;
}

const normalizeEmail = (email: string) => email.trim().toLowerCase();
const normalizeRecoveryCode = (code: string) => code.trim().toLowerCase().replaceAll(/\s+/g, '');

function minutesFrom(now: Date, minutes: number): Date {
  return new Date(now.getTime() + minutes * 60_000);
}

function userActor(user: SessionUser, info: RequestInfo): Actor {
  return { kind: 'user', userId: user.id, label: user.email, role: user.role, ip: info.ip };
}

export class AuthService {
  readonly #deps: AuthDeps;

  constructor(deps: AuthDeps) {
    this.#deps = deps;
  }

  /**
   * Primeiro fator. Sucesso cria uma sessão `pending_2fa`; o cliente segue para configurar ou
   * informar o código TOTP. Erros não revelam se o email existe.
   */
  async login(
    email: string,
    password: string,
    info: RequestInfo,
  ): Promise<IssuedSession & { next: 'totp_setup' | 'totp_verify' }> {
    const { db, clock } = this.#deps;
    const now = clock.now();
    const user = await db.query.users.findFirst({ where: eq(users.email, normalizeEmail(email)) });

    if (!user || user.disabledAt) {
      await verifyPassword(password, await DUMMY_HASH_PROMISE);
      await recordAudit(
        db,
        { kind: 'system', label: normalizeEmail(email) },
        {
          action: 'auth.login_failed',
          allowed: false,
          details: { reason: user ? 'disabled' : 'unknown_email', ip: info.ip },
        },
      );
      throw problems.unauthorized('Email ou senha incorretos.');
    }
    if (user.lockedUntil && user.lockedUntil > now) {
      throw problems.tooManyRequests('Muitas tentativas. Aguarde alguns minutos e tente de novo.');
    }

    const actor = userActor(user, info);
    if (!(await verifyPassword(password, user.passwordHash))) {
      await this.#registerFailure(user.id, user.failedLogins, now);
      await recordAudit(db, actor, { action: 'auth.login_failed', allowed: false, details: { reason: 'password' } });
      throw problems.unauthorized('Email ou senha incorretos.');
    }

    const issued = await this.#createSession(user.id, 'pending_2fa', minutesFrom(now, PENDING_SESSION_MINUTES), info);
    await recordAudit(db, actor, { action: 'auth.password_ok' });
    return { ...issued, next: user.totpEnabledAt ? 'totp_verify' : 'totp_setup' };
  }

  /** Gera (ou regenera) o segredo TOTP de quem ainda não ativou o 2FA. */
  async beginTotpSetup(session: ResolvedSession): Promise<{ secret: string; otpauthUri: string }> {
    if (session.stage !== 'pending_2fa' || session.totpEnabled) {
      throw problems.conflict('O 2FA já está ativo para este usuário.');
    }
    const secret = generateTotpSecret();
    await this.#deps.db
      .update(users)
      .set({ totpSecretEnc: this.#deps.secretBox.encrypt(secret) })
      .where(eq(users.id, session.user.id));
    return { secret, otpauthUri: totpUri({ secret, account: session.user.email, issuer: TOTP_ISSUER }) };
  }

  /**
   * Segundo fator: código TOTP (ou de recuperação, se o 2FA já está ativo). Na primeira vez ativa o
   * 2FA e devolve os códigos de recuperação, mostrados uma única vez. A sessão é trocada por uma nova
   * (`active`), com token e CSRF novos.
   */
  async completeSecondFactor(
    session: ResolvedSession,
    input: { code?: string | undefined; recoveryCode?: string | undefined },
    info: RequestInfo,
  ): Promise<IssuedSession & { recoveryCodes: string[] | null }> {
    const { db, clock, secretBox } = this.#deps;
    if (session.stage !== 'pending_2fa') throw problems.conflict('Sessão já autenticada.');
    const now = clock.now();
    const user = await db.query.users.findFirst({ where: eq(users.id, session.user.id) });
    if (!user?.totpSecretEnc || user.disabledAt) throw problems.unauthorized('Configure o 2FA antes de continuar.');
    if (user.lockedUntil && user.lockedUntil > now) {
      throw problems.tooManyRequests('Muitas tentativas. Aguarde alguns minutos e tente de novo.');
    }
    const actor = userActor(session.user, info);

    let usedRecoveryCode = false;
    let acceptedStep: number | null = null;
    if (input.code !== undefined) {
      const check = verifyTotp(secretBox.decrypt(user.totpSecretEnc), input.code, {
        at: now,
        lastUsedStep: user.totpLastStep,
      });
      acceptedStep = check?.step ?? null;
    } else if (input.recoveryCode !== undefined && user.totpEnabledAt) {
      usedRecoveryCode = await this.#consumeRecoveryCode(user.id, input.recoveryCode, now);
    }

    if (acceptedStep === null && !usedRecoveryCode) {
      await this.#registerFailure(user.id, user.failedLogins, now);
      await recordAudit(db, actor, { action: 'auth.second_factor_failed', allowed: false });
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
      await tx.update(sessions).set({ revokedAt: now }).where(eq(sessions.id, session.sessionId));
      const ttlMinutes = this.#deps.sessionTtlHours * 60;
      return this.#createSession(user.id, 'active', minutesFrom(now, ttlMinutes), info, tx);
    });

    await recordAudit(db, actor, {
      action: firstActivation ? 'auth.totp_enabled' : 'auth.login',
      details: usedRecoveryCode ? { recovery_code: true } : {},
    });
    return { ...issued, recoveryCodes: codes };
  }

  /** Resolve o cookie de sessão. Sessões expiradas, revogadas ou de usuário desativado não valem. */
  async resolve(token: string): Promise<ResolvedSession | null> {
    const { db, clock } = this.#deps;
    const now = clock.now();
    const rows = await db
      .select({ session: sessions, user: users })
      .from(sessions)
      .innerJoin(users, eq(users.id, sessions.userId))
      .where(and(eq(sessions.tokenHash, hashToken(token)), isNull(sessions.revokedAt), gt(sessions.expiresAt, now)))
      .limit(1);
    const row = rows[0];
    if (!row || row.user.disabledAt) return null;

    // Atualiza "visto por último" no máximo uma vez por minuto.
    if (now.getTime() - row.session.lastSeenAt.getTime() > 60_000) {
      await db.update(sessions).set({ lastSeenAt: now }).where(eq(sessions.id, row.session.id));
    }
    return {
      sessionId: row.session.id,
      stage: row.session.stage,
      csrfToken: row.session.csrfToken,
      expiresAt: row.session.expiresAt,
      totpEnabled: row.user.totpEnabledAt !== null,
      user: { id: row.user.id, email: row.user.email, name: row.user.name, role: row.user.role },
    };
  }

  async logout(session: ResolvedSession, info: RequestInfo): Promise<void> {
    const { db, clock } = this.#deps;
    await db.update(sessions).set({ revokedAt: clock.now() }).where(eq(sessions.id, session.sessionId));
    await recordAudit(db, userActor(session.user, info), { action: 'auth.logout' });
  }

  async listSessions(userId: string) {
    const { db, clock } = this.#deps;
    return db
      .select({
        id: sessions.id,
        stage: sessions.stage,
        ip: sessions.ip,
        userAgent: sessions.userAgent,
        createdAt: sessions.createdAt,
        lastSeenAt: sessions.lastSeenAt,
        expiresAt: sessions.expiresAt,
      })
      .from(sessions)
      .where(and(eq(sessions.userId, userId), isNull(sessions.revokedAt), gt(sessions.expiresAt, clock.now())))
      .orderBy(desc(sessions.lastSeenAt));
  }

  /** Revoga uma sessão do próprio usuário (ex.: "sair deste outro computador"). */
  async revokeSession(session: ResolvedSession, sessionId: string, info: RequestInfo): Promise<void> {
    const { db, clock } = this.#deps;
    const result = await db
      .update(sessions)
      .set({ revokedAt: clock.now() })
      .where(and(eq(sessions.id, sessionId), eq(sessions.userId, session.user.id), isNull(sessions.revokedAt)))
      .returning({ id: sessions.id });
    if (result.length === 0) throw problems.notFound('Sessão não encontrada.');
    await recordAudit(db, userActor(session.user, info), {
      action: 'auth.session_revoked',
      targetType: 'session',
      targetId: sessionId,
    });
  }

  async #createSession(
    userId: string,
    stage: 'pending_2fa' | 'active',
    expiresAt: Date,
    info: RequestInfo,
    executor: Pick<Database, 'insert'> = this.#deps.db,
  ): Promise<IssuedSession> {
    const token = generateToken();
    const csrfToken = generateToken();
    await executor.insert(sessions).values({
      id: uuidv7(),
      userId,
      tokenHash: hashToken(token),
      csrfToken,
      stage,
      ip: info.ip,
      userAgent: info.userAgent?.slice(0, 500) ?? null,
      expiresAt,
    });
    return { token, csrfToken, expiresAt };
  }

  async #registerFailure(userId: string, previousFailures: number, now: Date): Promise<void> {
    const failures = previousFailures + 1;
    const lock = failures >= MAX_FAILED_LOGINS;
    await this.#deps.db
      .update(users)
      .set({ failedLogins: lock ? 0 : failures, lockedUntil: lock ? minutesFrom(now, LOCK_MINUTES) : null })
      .where(eq(users.id, userId));
  }

  async #consumeRecoveryCode(userId: string, code: string, now: Date): Promise<boolean> {
    const used = await this.#deps.db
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
    return used.length > 0;
  }
}
