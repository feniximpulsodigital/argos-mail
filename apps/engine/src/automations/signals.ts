/**
 * Sinais de mudança nos contatos: os services de contatos, listas, importação, rastreamento e eventos
 * avisam aqui, e daqui saem (1) a marcação dos segmentos para recálculo e (2) a entrada nas automações
 * cujo gatilho combina. A entrada é gravada na mesma transação de quem avisou (quando há uma): o
 * contato não fica de fora de uma jornada porque o processo caiu entre o commit e a fila.
 *
 * Os destinatários (segmentos e automações) são ligados depois de criados (`attach`), porque eles
 * também dependem dos services que emitem sinais.
 */
import type { DbExecutor } from '../db/client.ts';
import type { AutomationTrigger } from './graph.ts';

export type TriggerMatch = (trigger: AutomationTrigger) => boolean;

export interface EnrollEntry {
  contactId: string;
  /**
   * Ocorrência do gatilho (no modo "toda vez", a mesma ocorrência não entra duas vezes): id do evento,
   * data do aniversário etc. Sem ela, cada sinal é uma ocorrência nova.
   */
  occurrence?: string;
  data: Record<string, unknown>;
}

export interface EnrollRequest {
  workspaceId: string;
  kind: AutomationTrigger['kind'];
  /** O gatilho desta automação combina com o que aconteceu? */
  matches: TriggerMatch;
  entries: readonly EnrollEntry[];
  /** Só esta automação (gatilho por data, que roda automação por automação). */
  automationId?: string;
}

export interface SignalTargets {
  markSegmentsDirty(executor: DbExecutor, workspaceId: string): Promise<void>;
  enroll(executor: DbExecutor, request: EnrollRequest): Promise<number>;
  /** Meta atingida: o evento encerra as jornadas das automações que têm esse evento como meta. */
  goalReached(
    executor: DbExecutor,
    workspaceId: string,
    eventName: string,
    contactIds: readonly string[],
  ): Promise<void>;
}

export class Signals {
  #targets: SignalTargets | null = null;

  attach(targets: SignalTargets): void {
    this.#targets = targets;
  }

  async contactsChanged(executor: DbExecutor, workspaceId: string): Promise<void> {
    await this.#targets?.markSegmentsDirty(executor, workspaceId);
  }

  async listJoined(executor: DbExecutor, workspaceId: string, listId: string, contactIds: readonly string[]) {
    if (contactIds.length === 0) return;
    await this.contactsChanged(executor, workspaceId);
    await this.#targets?.enroll(executor, {
      workspaceId,
      kind: 'list_joined',
      matches: (t) => t.kind === 'list_joined' && t.list_id === listId,
      entries: contactIds.map((contactId) => ({ contactId, data: { list_id: listId } })),
    });
  }

  async fieldsChanged(executor: DbExecutor, workspaceId: string, contactId: string, fields: readonly string[]) {
    await this.contactsChanged(executor, workspaceId);
    if (fields.length === 0) return;
    await this.#targets?.enroll(executor, {
      workspaceId,
      kind: 'field_changed',
      matches: (t) => t.kind === 'field_changed' && fields.includes(t.field),
      entries: [{ contactId, data: { fields } }],
    });
  }

  async emailActivity(
    executor: DbExecutor,
    workspaceId: string,
    contactId: string,
    activity: { action: 'opened' | 'clicked'; messageId: string; broadcastId: string | null; url?: string },
  ) {
    await this.contactsChanged(executor, workspaceId);
    await this.#targets?.enroll(executor, {
      workspaceId,
      kind: 'email_activity',
      matches: (t) =>
        t.kind === 'email_activity' &&
        t.action === activity.action &&
        (t.broadcast_id === undefined || t.broadcast_id === activity.broadcastId),
      entries: [
        {
          contactId,
          occurrence: `${activity.action}:${activity.messageId}`,
          data: {
            action: activity.action,
            message_id: activity.messageId,
            broadcast_id: activity.broadcastId,
            ...(activity.url ? { url: activity.url } : {}),
          },
        },
      ],
    });
  }

  async eventsReceived(
    executor: DbExecutor,
    workspaceId: string,
    events: readonly { id: string; contactId: string; name: string; properties: Record<string, unknown> }[],
  ) {
    if (events.length === 0) return;
    await this.contactsChanged(executor, workspaceId);
    const byName = new Map<string, (typeof events)[number][]>();
    for (const event of events) byName.set(event.name, [...(byName.get(event.name) ?? []), event]);
    for (const [name, list] of byName) {
      await this.#targets?.goalReached(
        executor,
        workspaceId,
        name,
        list.map((e) => e.contactId),
      );
      await this.#targets?.enroll(executor, {
        workspaceId,
        kind: 'event',
        matches: (t) => t.kind === 'event' && t.name === name,
        entries: list.map((event) => ({
          contactId: event.contactId,
          occurrence: `event:${event.id}`,
          data: { event_id: event.id, name, properties: event.properties },
        })),
      });
    }
  }

  async segmentEntered(executor: DbExecutor, workspaceId: string, segmentId: string, contactIds: readonly string[]) {
    if (contactIds.length === 0) return;
    await this.#targets?.enroll(executor, {
      workspaceId,
      kind: 'segment_entered',
      matches: (t) => t.kind === 'segment_entered' && t.segment_id === segmentId,
      entries: contactIds.map((contactId) => ({ contactId, data: { segment_id: segmentId } })),
    });
  }
}
