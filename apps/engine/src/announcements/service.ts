/** Comunicados da plataforma (seção 3.5): o master substitui o conjunto inteiro; o console mostra os vigentes. */
import type { Clock } from '@argos/shared/dates';
import type { AnnouncementsBody } from '@argos/shared/internal-api';
import { and, asc, gt, isNull, lte, or } from 'drizzle-orm';
import type { Database } from '../db/client.ts';
import { announcements } from '../db/schema.ts';

export class AnnouncementsService {
  readonly #db: Database;
  readonly #clock: Clock;

  constructor(db: Database, clock: Clock) {
    this.#db = db;
    this.#clock = clock;
  }

  async replace(body: AnnouncementsBody): Promise<void> {
    await this.#db.transaction(async (tx) => {
      await tx.delete(announcements);
      if (body.announcements.length === 0) return;
      await tx.insert(announcements).values(
        body.announcements.map((a) => ({
          id: a.id,
          title: a.title,
          body: a.body,
          severity: a.severity,
          startsAt: new Date(a.starts_at),
          endsAt: a.ends_at ? new Date(a.ends_at) : null,
        })),
      );
    });
  }

  async active() {
    const now = this.#clock.now();
    const rows = await this.#db
      .select()
      .from(announcements)
      .where(and(lte(announcements.startsAt, now), or(isNull(announcements.endsAt), gt(announcements.endsAt, now))))
      .orderBy(asc(announcements.startsAt));
    return rows.map((a) => ({
      id: a.id,
      title: a.title,
      body: a.body,
      severity: a.severity,
      starts_at: a.startsAt.toISOString(),
      ends_at: a.endsAt?.toISOString() ?? null,
    }));
  }
}
