/** Tipos de segmentos, eventos, automações e jornadas (snake_case, como a API). */
import type { Contact } from './api.ts';

export type FieldType = 'text' | 'number' | 'date' | 'json';

export interface FieldCondition {
  type: 'field';
  field: string;
  operator: string;
  value?: string | number | string[];
  days?: number;
}
export interface ListCondition {
  type: 'list';
  list_id: string;
  status?: 'active' | 'pending' | 'unsubscribed' | 'bounced' | 'complained';
  negate?: boolean;
}
export interface EmailCondition {
  type: 'email';
  action: 'received' | 'opened' | 'clicked';
  broadcast_id?: string;
  link_url?: string;
  within_days?: number;
  negate?: boolean;
}
export interface PropertyFilter {
  path: string;
  operator: string;
  value?: string | number;
}
export interface EventCondition {
  type: 'event';
  name: string;
  within_days?: number;
  properties?: PropertyFilter[];
  aggregate?: { fn: 'count' | 'sum_value'; operator: 'gt' | 'gte' | 'eq' | 'lte' | 'lt'; value: number };
  negate?: boolean;
}
export interface GroupCondition {
  type: 'group';
  operator: 'and' | 'or';
  conditions: ConditionNode[];
  negate?: boolean;
}
export type ConditionNode = GroupCondition | FieldCondition | ListCondition | EmailCondition | EventCondition;

export const EMPTY_GROUP: GroupCondition = { type: 'group', operator: 'and', conditions: [] };

export interface Segment {
  id: string;
  name: string;
  description: string | null;
  definition: ConditionNode;
  status: 'building' | 'ready';
  contacts_count: number;
  relative_dates: boolean;
  computed_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface SegmentPreview {
  count: number;
  sample: Contact[];
}

export interface EventName {
  name: string;
  count: number;
  last_seen_at: string;
}

export type AutomationTrigger =
  | { kind: 'list_joined'; list_id: string }
  | { kind: 'segment_entered'; segment_id: string }
  | { kind: 'event'; name: string }
  | { kind: 'email_activity'; action: 'opened' | 'clicked'; broadcast_id?: string }
  | { kind: 'field_changed'; field: string }
  | { kind: 'date'; field: string; mode: 'anniversary' | 'exact'; offset_days: number };
export type TriggerKind = AutomationTrigger['kind'];

interface NodeBase {
  id: string;
  position?: { x: number; y: number };
  label?: string;
}
export type AutomationNode = NodeBase &
  (
    | { type: 'wait'; config: { amount: number; unit: 'minutes' | 'hours' | 'days' }; next?: string | null }
    | {
        type: 'send_email';
        config: { template_id: string; sender_id: string; subject?: string; list_id?: string };
        next?: string | null;
      }
    | { type: 'condition'; config: { condition: ConditionNode }; yes?: string | null; no?: string | null }
    | { type: 'filter'; config: { condition: ConditionNode }; next?: string | null }
    | { type: 'list_add'; config: { list_id: string }; next?: string | null }
    | { type: 'list_remove'; config: { list_id: string }; next?: string | null }
    | { type: 'ab_split'; config: { variants: { key: string; weight: number; next?: string | null }[] } }
    | {
        type: 'webhook';
        config: { url: string; secret?: string; has_secret?: boolean; headers?: Record<string, string> };
        next?: string | null;
      }
    | {
        type: 'list_status';
        config: { list_id: string };
        active?: string | null;
        pending?: string | null;
        unsubscribed?: string | null;
        none?: string | null;
      }
    | { type: 'exit'; config: Record<string, never> }
  );
export type NodeType = AutomationNode['type'];

export interface AutomationGraph {
  start: string | null;
  nodes: AutomationNode[];
}

export type AutomationStatus = 'draft' | 'active' | 'paused';

export interface Automation {
  id: string;
  name: string;
  description: string | null;
  status: AutomationStatus;
  trigger: AutomationTrigger;
  entry_conditions: ConditionNode | null;
  entry_mode: 'once' | 'every';
  goal_event: string | null;
  graph: AutomationGraph;
  activated_at: string | null;
  paused_at: string | null;
  created_at: string;
  updated_at: string;
  journeys?: { active: number; completed: number; exited: number; failed: number };
}

export type JourneyStatus = 'active' | 'completed' | 'exited' | 'failed';

export interface Journey {
  id: string;
  automation_id: string;
  contact_id: string;
  email?: string;
  status: JourneyStatus;
  node_id: string | null;
  next_run_at: string | null;
  wait_until: string | null;
  attempts: number;
  exit_reason: string | null;
  error: string | null;
  entered_at: string;
  finished_at: string | null;
}

export interface JourneyDetail extends Journey {
  steps: {
    node_id: string;
    node_type: string;
    outcome: string;
    branch: string | null;
    detail: Record<string, unknown> | null;
    occurred_at: string;
  }[];
}

export interface NodeStats {
  visits: number;
  completed: number;
  skipped: number;
  errors: number;
  waiting: number;
  skipped_reasons: Record<string, number>;
  branches: Record<string, number>;
}

export interface AutomationStats {
  journeys: { total: number; active: number; completed: number; exited: number; failed: number; goal_reached: number };
  nodes: Record<string, NodeStats>;
}

/** Saídas de cada tipo de passo (as mesmas do servidor). */
export function outputsOf(node: AutomationNode): string[] {
  switch (node.type) {
    case 'condition':
      return ['yes', 'no'];
    case 'ab_split':
      return node.config.variants.map((v) => v.key);
    case 'list_status':
      return ['active', 'pending', 'unsubscribed', 'none'];
    case 'exit':
      return [];
    default:
      return ['next'];
  }
}

export function targetOf(node: AutomationNode, output: string): string | null {
  if (node.type === 'ab_split') return node.config.variants.find((v) => v.key === output)?.next ?? null;
  const value = (node as unknown as Record<string, unknown>)[output];
  return typeof value === 'string' ? value : null;
}

export function withTarget(node: AutomationNode, output: string, target: string | null): AutomationNode {
  if (node.type === 'ab_split') {
    return {
      ...node,
      config: { variants: node.config.variants.map((v) => (v.key === output ? { ...v, next: target } : v)) },
    };
  }
  return { ...node, [output]: target };
}
