/**
 * Automações: lista, editor em canvas (gatilho na raiz, passos ligados pelas saídas), estatísticas por
 * passo sobre o próprio canvas e as jornadas por contato com o histórico de cada passo.
 */
import { Alert, Badge, Button, SelectField, TextField } from '@argos/ui';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import {
  Background,
  Controls,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  useEdgesState,
  useNodesState,
  type Connection,
  type Edge,
  type Node,
  type NodeProps,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { createContext, useContext, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, type Page } from '../api.ts';
import { Cell, Checkbox, ConfirmButton, Empty, ErrorAlert, PageHeader, Section, Table } from '../components.tsx';
import { useConsole, useWorkspaceKey } from '../console-context.tsx';
import { formatDateTime } from '../format.ts';
import {
  EMPTY_GROUP,
  outputsOf,
  targetOf,
  withTarget,
  type Automation,
  type AutomationGraph,
  type AutomationNode,
  type AutomationStats,
  type AutomationStatus,
  type AutomationTrigger,
  type ConditionNode,
  type Journey,
  type JourneyDetail,
  type JourneyStatus,
  type NodeStats,
  type NodeType,
  type TriggerKind,
} from '../intelligence-api.ts';
import { ConditionBuilder, useEventNames } from './conditions.tsx';
import { useFields, useLists } from './contacts.tsx';
import { useSegments } from './segments.tsx';
import { useSenders } from './senders.tsx';
import { useTemplates } from './templates.tsx';

const STATUS_TONES: Record<AutomationStatus, 'success' | 'warning' | 'neutral'> = {
  draft: 'neutral',
  active: 'success',
  paused: 'warning',
};
const JOURNEY_TONES: Record<JourneyStatus, 'success' | 'warning' | 'error' | 'neutral'> = {
  active: 'warning',
  completed: 'success',
  exited: 'neutral',
  failed: 'error',
};
const TRIGGER_KINDS: TriggerKind[] = [
  'list_joined',
  'segment_entered',
  'event',
  'email_activity',
  'field_changed',
  'date',
];
const STEP_TYPES: NodeType[] = [
  'wait',
  'send_email',
  'condition',
  'filter',
  'list_add',
  'list_remove',
  'ab_split',
  'webhook',
  'list_status',
  'exit',
];
const TRIGGER_ID = '__trigger';

export function AutomationsPage() {
  const { t } = useTranslation();
  const { can } = useConsole();
  const key = useWorkspaceKey('automations');
  const automations = useQuery({
    queryKey: key,
    queryFn: () => api.request<{ data: Automation[] }>('GET', '/v1/automations'),
  });
  const rows = automations.data?.data ?? [];
  return (
    <>
      <PageHeader
        title={t('automations.title')}
        intro={t('automations.intro')}
        actions={
          can('automations.write') && (
            <Link to="/automations/$automationId" params={{ automationId: 'new' }}>
              <Button>{t('automations.new')}</Button>
            </Link>
          )
        }
      />
      <Section>
        <ErrorAlert error={automations.error} />
        <Table
          head={[
            t('automations.name'),
            t('automations.trigger'),
            t('automations.status'),
            t('automations.journeysActive'),
            t('automations.journeysDone'),
          ]}
          empty={automations.isSuccess && rows.length === 0 ? <Empty>{t('automations.empty')}</Empty> : undefined}
        >
          {rows.map((row) => (
            <tr key={row.id} className="border-b border-slate-100">
              <Cell>
                <Link
                  to="/automations/$automationId"
                  params={{ automationId: row.id }}
                  className="font-medium text-brand-700 hover:underline"
                >
                  {row.name}
                </Link>
              </Cell>
              <Cell>{t(`automations.triggers.${row.trigger.kind}`)}</Cell>
              <Cell>
                <Badge tone={STATUS_TONES[row.status]}>{t(`automations.statuses.${row.status}`)}</Badge>
              </Cell>
              <Cell>{row.journeys?.active ?? 0}</Cell>
              <Cell>{row.journeys?.completed ?? 0}</Cell>
            </tr>
          ))}
        </Table>
      </Section>
    </>
  );
}

// ---------------------------------------------------------------------------------------------
// Gatilho

function defaultTrigger(kind: TriggerKind, refs: { list: string; segment: string }): AutomationTrigger {
  switch (kind) {
    case 'list_joined':
      return { kind, list_id: refs.list };
    case 'segment_entered':
      return { kind, segment_id: refs.segment };
    case 'event':
      return { kind, name: '' };
    case 'email_activity':
      return { kind, action: 'opened' };
    case 'field_changed':
      return { kind, field: 'first_name' };
    case 'date':
      return { kind, field: 'created_at', mode: 'anniversary', offset_days: 0 };
  }
}

function TriggerEditor({
  trigger,
  onChange,
  disabled,
}: {
  trigger: AutomationTrigger;
  onChange: (next: AutomationTrigger) => void;
  disabled: boolean;
}) {
  const { t } = useTranslation();
  const lists = useLists().data?.data ?? [];
  const segments = useSegments().data?.data ?? [];
  const fields = useFields().data?.data ?? [];
  const refs = { list: lists[0]?.id ?? '', segment: segments[0]?.id ?? '' };
  const contactFields = [
    'email',
    'first_name',
    'last_name',
    'phone',
    'external_id',
    'language',
    'timezone',
    'address',
    ...fields.map((f) => `custom.${f.key}`),
  ];
  const dateFields = ['created_at', ...fields.filter((f) => f.type === 'date').map((f) => `custom.${f.key}`)];
  const labelOf = (field: string) =>
    field.startsWith('custom.')
      ? (fields.find((f) => `custom.${f.key}` === field)?.label ?? field)
      : t(`conditions.fields.${field}`, { defaultValue: field });
  return (
    <fieldset disabled={disabled} className="grid gap-3 md:grid-cols-3">
      <SelectField
        label={t('automations.trigger')}
        value={trigger.kind}
        onChange={(event) => {
          onChange(defaultTrigger(event.target.value as TriggerKind, refs));
        }}
      >
        {TRIGGER_KINDS.map((kind) => (
          <option key={kind} value={kind}>
            {t(`automations.triggers.${kind}`)}
          </option>
        ))}
      </SelectField>
      {trigger.kind === 'list_joined' && (
        <SelectField
          label={t('automations.triggerList')}
          value={trigger.list_id}
          onChange={(event) => {
            onChange({ ...trigger, list_id: event.target.value });
          }}
        >
          {lists.map((list) => (
            <option key={list.id} value={list.id}>
              {list.name}
            </option>
          ))}
        </SelectField>
      )}
      {trigger.kind === 'segment_entered' && (
        <SelectField
          label={t('automations.triggerSegment')}
          value={trigger.segment_id}
          onChange={(event) => {
            onChange({ ...trigger, segment_id: event.target.value });
          }}
        >
          {segments.map((segment) => (
            <option key={segment.id} value={segment.id}>
              {segment.name}
            </option>
          ))}
        </SelectField>
      )}
      {trigger.kind === 'event' && (
        <TextField
          label={t('automations.triggerEvent')}
          list="argos-trigger-events"
          required
          value={trigger.name}
          onChange={(event) => {
            onChange({ ...trigger, name: event.target.value });
          }}
        />
      )}
      {trigger.kind === 'email_activity' && (
        <SelectField
          label={t('automations.triggerAction')}
          value={trigger.action}
          onChange={(event) => {
            onChange({ ...trigger, action: event.target.value as 'opened' | 'clicked' });
          }}
        >
          <option value="opened">{t('conditions.actions.opened')}</option>
          <option value="clicked">{t('conditions.actions.clicked')}</option>
        </SelectField>
      )}
      {trigger.kind === 'field_changed' && (
        <SelectField
          label={t('automations.triggerField')}
          value={trigger.field}
          onChange={(event) => {
            onChange({ ...trigger, field: event.target.value });
          }}
        >
          {contactFields.map((field) => (
            <option key={field} value={field}>
              {labelOf(field)}
            </option>
          ))}
        </SelectField>
      )}
      {trigger.kind === 'date' && (
        <>
          <SelectField
            label={t('automations.triggerField')}
            value={trigger.field}
            onChange={(event) => {
              onChange({ ...trigger, field: event.target.value });
            }}
          >
            {dateFields.map((field) => (
              <option key={field} value={field}>
                {labelOf(field)}
              </option>
            ))}
          </SelectField>
          <SelectField
            label={t('automations.dateMode')}
            value={trigger.mode}
            onChange={(event) => {
              onChange({ ...trigger, mode: event.target.value as 'anniversary' | 'exact' });
            }}
          >
            <option value="anniversary">{t('automations.dateModes.anniversary')}</option>
            <option value="exact">{t('automations.dateModes.exact')}</option>
          </SelectField>
          <TextField
            label={t('automations.offsetDays')}
            type="number"
            min={-365}
            max={365}
            value={trigger.offset_days}
            onChange={(event) => {
              onChange({ ...trigger, offset_days: Math.trunc(Number(event.target.value)) });
            }}
          />
        </>
      )}
    </fieldset>
  );
}

// ---------------------------------------------------------------------------------------------
// Canvas

interface StepData extends Record<string, unknown> {
  step: AutomationNode | null;
  stats: NodeStats | undefined;
  selected: boolean;
}
type StepNode = Node<StepData, 'step'>;

/** Rótulos traduzidos para os nós (o componente do nó não recebe `t` por props). */
const LabelsContext = createContext<(key: string, options?: Record<string, unknown>) => string>((key) => key);

function summary(step: AutomationNode, t: (key: string, options?: Record<string, unknown>) => string): string {
  switch (step.type) {
    case 'wait':
      return `${String(step.config.amount)} ${t(`automations.units.${step.config.unit}`)}`;
    case 'webhook':
      return step.config.url;
    case 'ab_split':
      return step.config.variants.map((v) => `${v.key}: ${String(v.weight)}`).join(' · ');
    default:
      return '';
  }
}

function StepNodeView({ data }: NodeProps<StepNode>) {
  const t = useContext(LabelsContext);
  const { step, stats, selected } = data;
  if (!step) {
    return (
      <div className="rounded-md border-2 border-brand-600 bg-brand-50 px-4 py-2 text-sm font-medium">
        {t('automations.triggerNode')}
        <Handle type="source" position={Position.Bottom} id="start" />
      </div>
    );
  }
  const outputs = outputsOf(step);
  return (
    <div
      className={`min-w-48 rounded-md border bg-white px-3 py-2 text-sm shadow-sm ${selected ? 'border-brand-600 ring-2 ring-brand-200' : 'border-slate-300'}`}
      data-testid={`step-${step.id}`}
    >
      <Handle type="target" position={Position.Top} />
      <p className="text-xs uppercase text-slate-500">{t(`automations.steps.${step.type}`)}</p>
      <p className="font-medium">{step.label ?? step.id}</p>
      {summary(step, t) !== '' && <p className="max-w-56 truncate text-xs text-slate-500">{summary(step, t)}</p>}
      {stats && (
        <p className="mt-1 text-xs text-slate-600">
          {stats.visits} {t('automations.visits')}
          {stats.waiting > 0 && ` · ${String(stats.waiting)} ${t('automations.waiting')}`}
          {stats.skipped > 0 && ` · ${String(stats.skipped)} ${t('automations.skipped')}`}
          {stats.errors > 0 && ` · ${String(stats.errors)} ${t('automations.errors')}`}
        </p>
      )}
      {outputs.length > 0 && (
        <div className="mt-2 flex justify-between gap-2 text-[10px] text-slate-500">
          {outputs.map((output) => (
            <span key={output}>
              {t(`automations.outputs.${output}`, { defaultValue: output })}
              {stats?.branches[output] !== undefined && ` (${String(stats.branches[output])})`}
            </span>
          ))}
        </div>
      )}
      {outputs.map((output, index) => (
        <Handle
          key={output}
          type="source"
          position={Position.Bottom}
          id={output}
          style={{ left: `${String(((index + 1) / (outputs.length + 1)) * 100)}%` }}
        />
      ))}
    </div>
  );
}

const NODE_TYPES = { step: StepNodeView };

function positionOf(step: AutomationNode, index: number) {
  return step.position ?? { x: 80 + (index % 3) * 260, y: 140 + Math.floor(index / 3) * 160 };
}

function edgesOf(graph: AutomationGraph): Edge[] {
  const edges: Edge[] = [];
  const marker = { type: MarkerType.ArrowClosed };
  if (graph.start) {
    edges.push({
      id: `${TRIGGER_ID}-start`,
      source: TRIGGER_ID,
      sourceHandle: 'start',
      target: graph.start,
      markerEnd: marker,
    });
  }
  for (const step of graph.nodes) {
    for (const output of outputsOf(step)) {
      const to = targetOf(step, output);
      if (to) {
        edges.push({
          id: `${step.id}-${output}`,
          source: step.id,
          sourceHandle: output,
          target: to,
          markerEnd: marker,
          ...(output === 'next' ? {} : { label: output }),
        });
      }
    }
  }
  return edges;
}

function newStepId(graph: AutomationGraph, type: NodeType): string {
  let n = graph.nodes.length + 1;
  while (graph.nodes.some((s) => s.id === `${type}-${String(n)}`)) n++;
  return `${type}-${String(n)}`;
}

function Canvas({
  graph,
  onChange,
  stats,
  selected,
  onSelect,
  locked,
}: {
  graph: AutomationGraph;
  onChange: (next: AutomationGraph) => void;
  stats: AutomationStats | undefined;
  selected: string | null;
  onSelect: (id: string | null) => void;
  locked: boolean;
}) {
  const { t } = useTranslation();
  const label = (key: string, options?: Record<string, unknown>) => t(key, options ?? {});
  const fromGraph = useMemo<StepNode[]>(
    () => [
      {
        id: TRIGGER_ID,
        type: 'step',
        position: { x: 340, y: 20 },
        data: { step: null, stats: undefined, selected: false },
        deletable: false,
      },
      ...graph.nodes.map((step, index) => ({
        id: step.id,
        type: 'step' as const,
        position: positionOf(step, index),
        // Remoção de passo é pelo painel (limpa as ligações).
        deletable: false,
        data: { step, stats: stats?.nodes[step.id], selected: step.id === selected },
      })),
    ],
    [graph, stats, selected],
  );
  const [nodes, setNodes, onNodesChange] = useNodesState<StepNode>(fromGraph);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>(edgesOf(graph));
  useEffect(() => {
    setNodes(fromGraph);
  }, [fromGraph, setNodes]);
  useEffect(() => {
    setEdges(edgesOf(graph));
  }, [graph, setEdges]);

  const connect = (connection: Connection) => {
    if (locked || connection.source === connection.target) return;
    if (connection.source === TRIGGER_ID) {
      onChange({ ...graph, start: connection.target });
      return;
    }
    onChange({
      ...graph,
      nodes: graph.nodes.map((step) =>
        step.id === connection.source ? withTarget(step, connection.sourceHandle ?? 'next', connection.target) : step,
      ),
    });
  };
  const removeEdges = (removed: Edge[]) => {
    if (locked) return;
    let next = graph;
    for (const edge of removed) {
      if (edge.source === TRIGGER_ID) next = { ...next, start: null };
      else {
        next = {
          ...next,
          nodes: next.nodes.map((step) =>
            step.id === edge.source ? withTarget(step, edge.sourceHandle ?? 'next', null) : step,
          ),
        };
      }
    }
    onChange(next);
  };

  return (
    <LabelsContext.Provider value={label}>
      <div className="h-[560px] rounded-md border border-slate-200" data-testid="automation-canvas">
        <ReactFlow<StepNode>
          nodes={nodes}
          edges={edges}
          nodeTypes={NODE_TYPES}
          fitView
          nodesConnectable={!locked}
          nodesDraggable={!locked}
          deleteKeyCode={locked ? null : ['Backspace', 'Delete']}
          onNodesChange={onNodesChange}
          onEdgesChange={onEdgesChange}
          onNodeDragStop={(_event, node) => {
            if (locked || node.id === TRIGGER_ID) return;
            onChange({
              ...graph,
              nodes: graph.nodes.map((step) =>
                step.id === node.id
                  ? { ...step, position: { x: Math.round(node.position.x), y: Math.round(node.position.y) } }
                  : step,
              ),
            });
          }}
          onConnect={connect}
          onEdgesDelete={removeEdges}
          onNodeClick={(_event, node) => {
            onSelect(node.id === TRIGGER_ID ? null : node.id);
          }}
          onPaneClick={() => {
            onSelect(null);
          }}
        >
          <Background />
          <Controls showInteractive={false} />
        </ReactFlow>
      </div>
    </LabelsContext.Provider>
  );
}

// ---------------------------------------------------------------------------------------------
// Edição de um passo

function defaultStep(
  type: NodeType,
  id: string,
  refs: { list: string; template: string; sender: string },
): AutomationNode {
  switch (type) {
    case 'wait':
      return { id, type, config: { amount: 1, unit: 'days' } };
    case 'send_email':
      return { id, type, config: { template_id: refs.template, sender_id: refs.sender } };
    case 'condition':
      return { id, type, config: { condition: EMPTY_GROUP } };
    case 'filter':
      return { id, type, config: { condition: EMPTY_GROUP } };
    case 'list_add':
    case 'list_remove':
    case 'list_status':
      return { id, type, config: { list_id: refs.list } };
    case 'ab_split':
      return {
        id,
        type,
        config: {
          variants: [
            { key: 'A', weight: 50 },
            { key: 'B', weight: 50 },
          ],
        },
      };
    case 'webhook':
      return { id, type, config: { url: 'https://' } };
    case 'exit':
      return { id, type, config: {} };
  }
}

function StepEditor({
  step,
  onChange,
  onRemove,
  locked,
}: {
  step: AutomationNode;
  onChange: (next: AutomationNode) => void;
  onRemove: () => void;
  locked: boolean;
}) {
  const { t } = useTranslation();
  const lists = useLists().data?.data ?? [];
  const templates = (useTemplates().data?.data ?? []).filter((item) => item.category === 'marketing');
  const senders = useSenders().data?.data ?? [];
  const listSelect = (value: string, set: (id: string) => void, label = t('automations.list')) => (
    <SelectField
      label={label}
      value={value}
      onChange={(event) => {
        set(event.target.value);
      }}
    >
      {lists.map((list) => (
        <option key={list.id} value={list.id}>
          {list.name}
        </option>
      ))}
    </SelectField>
  );
  return (
    <fieldset disabled={locked} className="flex flex-col gap-3" data-testid="step-editor">
      <p className="text-xs uppercase text-slate-500">{t(`automations.steps.${step.type}`)}</p>
      <TextField
        label={t('automations.stepLabel')}
        value={step.label ?? ''}
        onChange={(event) => {
          const { label: _label, ...rest } = step;
          onChange(event.target.value === '' ? rest : { ...step, label: event.target.value });
        }}
      />
      {step.type === 'wait' && (
        <div className="grid grid-cols-2 gap-2">
          <TextField
            label={t('automations.amount')}
            type="number"
            min={1}
            value={step.config.amount}
            onChange={(event) => {
              onChange({
                ...step,
                config: { ...step.config, amount: Math.max(1, Math.trunc(Number(event.target.value))) },
              });
            }}
          />
          <SelectField
            label={t('automations.unit')}
            value={step.config.unit}
            onChange={(event) => {
              onChange({
                ...step,
                config: { ...step.config, unit: event.target.value as 'minutes' | 'hours' | 'days' },
              });
            }}
          >
            {(['minutes', 'hours', 'days'] as const).map((unit) => (
              <option key={unit} value={unit}>
                {t(`automations.units.${unit}`)}
              </option>
            ))}
          </SelectField>
        </div>
      )}
      {step.type === 'send_email' && (
        <>
          <SelectField
            label={t('automations.template')}
            value={step.config.template_id}
            onChange={(event) => {
              onChange({ ...step, config: { ...step.config, template_id: event.target.value } });
            }}
          >
            {templates.map((template) => (
              <option key={template.id} value={template.id}>
                {template.name}
              </option>
            ))}
          </SelectField>
          <SelectField
            label={t('automations.sender')}
            value={step.config.sender_id}
            onChange={(event) => {
              onChange({ ...step, config: { ...step.config, sender_id: event.target.value } });
            }}
          >
            {senders.map((sender) => (
              <option key={sender.id} value={sender.id}>
                {sender.name} &lt;{sender.email}&gt;
              </option>
            ))}
          </SelectField>
          <TextField
            label={t('automations.subject')}
            value={step.config.subject ?? ''}
            onChange={(event) => {
              const { subject: _s, ...config } = step.config;
              onChange({
                ...step,
                config: event.target.value === '' ? config : { ...config, subject: event.target.value },
              });
            }}
          />
          <SelectField
            label={t('automations.emailList')}
            value={step.config.list_id ?? ''}
            onChange={(event) => {
              const { list_id: _l, ...config } = step.config;
              onChange({
                ...step,
                config: event.target.value === '' ? config : { ...config, list_id: event.target.value },
              });
            }}
          >
            <option value="">{t('automations.emailListNone')}</option>
            {lists.map((list) => (
              <option key={list.id} value={list.id}>
                {list.name}
              </option>
            ))}
          </SelectField>
        </>
      )}
      {(step.type === 'condition' || step.type === 'filter') && (
        <ConditionBuilder
          value={step.config.condition}
          disabled={locked}
          onChange={(condition: ConditionNode) => {
            onChange({ ...step, config: { condition } });
          }}
        />
      )}
      {(step.type === 'list_add' || step.type === 'list_remove' || step.type === 'list_status') && (
        <>
          {listSelect(step.config.list_id, (id) => {
            onChange({ ...step, config: { list_id: id } });
          })}
          {step.type === 'list_add' && <p className="text-xs text-slate-500">{t('automations.listAddHint')}</p>}
        </>
      )}
      {step.type === 'ab_split' && (
        <div className="flex flex-col gap-2">
          <span className="text-sm font-medium">{t('automations.variants')}</span>
          {step.config.variants.map((variant, index) => (
            <div key={index} className="grid grid-cols-3 gap-2">
              <TextField
                label={t('automations.variantKey')}
                value={variant.key}
                onChange={(event) => {
                  onChange({
                    ...step,
                    config: {
                      variants: step.config.variants.map((v, i) =>
                        i === index ? { ...v, key: event.target.value } : v,
                      ),
                    },
                  });
                }}
              />
              <TextField
                label={t('automations.weight')}
                type="number"
                min={1}
                max={100}
                value={variant.weight}
                onChange={(event) => {
                  onChange({
                    ...step,
                    config: {
                      variants: step.config.variants.map((v, i) =>
                        i === index ? { ...v, weight: Math.max(1, Math.trunc(Number(event.target.value))) } : v,
                      ),
                    },
                  });
                }}
              />
              {step.config.variants.length > 2 && (
                <div className="flex items-end">
                  <Button
                    variant="secondary"
                    onClick={() => {
                      onChange({ ...step, config: { variants: step.config.variants.filter((_, i) => i !== index) } });
                    }}
                  >
                    {t('conditions.remove')}
                  </Button>
                </div>
              )}
            </div>
          ))}
          {step.config.variants.length < 4 && (
            <div>
              <Button
                variant="secondary"
                onClick={() => {
                  const key = String.fromCharCode(65 + step.config.variants.length);
                  onChange({ ...step, config: { variants: [...step.config.variants, { key, weight: 50 }] } });
                }}
              >
                {t('automations.addVariant')}
              </Button>
            </div>
          )}
        </div>
      )}
      {step.type === 'webhook' && (
        <>
          <TextField
            label={t('automations.url')}
            type="url"
            value={step.config.url}
            onChange={(event) => {
              onChange({ ...step, config: { ...step.config, url: event.target.value } });
            }}
          />
          <TextField
            label={t('automations.secret')}
            type="password"
            autoComplete="new-password"
            hint={step.config.has_secret ? t('automations.secretKept') : undefined}
            value={step.config.secret ?? ''}
            onChange={(event) => {
              const { secret: _s, ...config } = step.config;
              onChange({
                ...step,
                config: event.target.value === '' ? config : { ...config, secret: event.target.value },
              });
            }}
          />
        </>
      )}
      <div>
        <Button variant="secondary" onClick={onRemove}>
          {t('automations.removeStep')}
        </Button>
      </div>
    </fieldset>
  );
}

// ---------------------------------------------------------------------------------------------
// Jornadas

function Journeys({ automationId, refreshKey }: { automationId: string; refreshKey: number }) {
  const { t } = useTranslation();
  const [status, setStatus] = useState<JourneyStatus | ''>('');
  const [open, setOpen] = useState<string | null>(null);
  const key = useWorkspaceKey('journeys', automationId, status, refreshKey);
  const journeys = useInfiniteQuery({
    queryKey: key,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => {
      const params = new URLSearchParams({ limit: '50' });
      if (status !== '') params.set('status', status);
      if (pageParam) params.set('cursor', pageParam);
      return api.request<Page<Journey>>('GET', `/v1/automations/${automationId}/journeys?${params.toString()}`);
    },
    getNextPageParam: (last) => last.next_cursor,
  });
  const rows = journeys.data?.pages.flatMap((page) => page.data) ?? [];
  return (
    <Section
      title={t('automations.journeys')}
      actions={
        <SelectField
          label=""
          aria-label={t('automations.status')}
          value={status}
          onChange={(event) => {
            setStatus(event.target.value as JourneyStatus | '');
          }}
        >
          <option value="">—</option>
          {(['active', 'completed', 'exited', 'failed'] as const).map((s) => (
            <option key={s} value={s}>
              {t(`automations.journeyStatus.${s}`)}
            </option>
          ))}
        </SelectField>
      }
    >
      <ErrorAlert error={journeys.error} />
      <Table
        head={[
          t('automations.contact'),
          t('automations.status'),
          t('automations.currentStep'),
          t('automations.enteredAt'),
        ]}
        empty={journeys.isSuccess && rows.length === 0 ? <Empty>{t('automations.noJourneys')}</Empty> : undefined}
      >
        {rows.map((row) => (
          <tr key={row.id} className="border-b border-slate-100">
            <Cell>
              <button
                type="button"
                className="text-brand-700 hover:underline"
                onClick={() => {
                  setOpen(open === row.id ? null : row.id);
                }}
              >
                {row.email ?? row.contact_id}
              </button>
            </Cell>
            <Cell>
              <Badge tone={JOURNEY_TONES[row.status]}>{t(`automations.journeyStatus.${row.status}`)}</Badge>
              {row.exit_reason && <span className="ml-2 text-xs text-slate-500">{row.exit_reason}</span>}
            </Cell>
            <Cell>{row.node_id ?? '—'}</Cell>
            <Cell>{formatDateTime(row.entered_at)}</Cell>
          </tr>
        ))}
      </Table>
      {journeys.hasNextPage && (
        <Button className="mt-3" variant="secondary" onClick={() => void journeys.fetchNextPage()}>
          {t('common.loadMore')}
        </Button>
      )}
      {open && <JourneyHistory journeyId={open} />}
    </Section>
  );
}

function JourneyHistory({ journeyId }: { journeyId: string }) {
  const { t } = useTranslation();
  const key = useWorkspaceKey('journey', journeyId);
  const journey = useQuery({
    queryKey: key,
    queryFn: () => api.request<JourneyDetail>('GET', `/v1/journeys/${journeyId}`),
  });
  if (!journey.data) return <ErrorAlert error={journey.error} />;
  return (
    <div className="mt-4 rounded-md border border-slate-200 p-3" data-testid="journey-history">
      <p className="mb-2 font-medium">
        {t('automations.history')}: {journey.data.email}
      </p>
      <ol className="flex flex-col gap-2 text-sm">
        {journey.data.steps.map((step, index) => (
          <li key={index} className="border-l-2 border-brand-200 pl-3">
            <span className="font-medium">{step.node_id}</span> ·{' '}
            {t(`automations.steps.${step.node_type}`, { defaultValue: step.node_type })} ·{' '}
            {t(`automations.outcomes.${step.outcome}`, { defaultValue: step.outcome })}
            {step.branch && ` → ${t(`automations.outputs.${step.branch}`, { defaultValue: step.branch })}`}
            <span className="block text-xs text-slate-500">
              {formatDateTime(step.occurred_at)}
              {step.detail && ` · ${JSON.stringify(step.detail)}`}
            </span>
          </li>
        ))}
      </ol>
      {journey.data.error && <Alert tone="error">{journey.data.error}</Alert>}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// Página da automação

interface Draft {
  name: string;
  description: string;
  trigger: AutomationTrigger;
  entry_conditions: ConditionNode | null;
  entry_mode: 'once' | 'every';
  goal_event: string;
  graph: AutomationGraph;
}

function draftOf(automation: Automation | undefined, trigger: AutomationTrigger): Draft {
  return {
    name: automation?.name ?? '',
    description: automation?.description ?? '',
    trigger: automation?.trigger ?? trigger,
    entry_conditions: automation?.entry_conditions ?? null,
    entry_mode: automation?.entry_mode ?? 'once',
    goal_event: automation?.goal_event ?? '',
    graph: automation?.graph ?? { start: null, nodes: [] },
  };
}

/** O que vai para a API: sem campos só de leitura (`has_secret`). */
function bodyOf(draft: Draft) {
  return {
    name: draft.name,
    description: draft.description === '' ? null : draft.description,
    trigger: draft.trigger,
    entry_conditions: draft.entry_conditions,
    entry_mode: draft.entry_mode,
    goal_event: draft.goal_event.trim() === '' ? null : draft.goal_event.trim(),
    graph: {
      start: draft.graph.start,
      nodes: draft.graph.nodes.map((step) => {
        if (step.type !== 'webhook') return step;
        const { has_secret: _h, ...config } = step.config;
        return { ...step, config };
      }),
    },
  };
}

function AutomationEditor({ automation }: { automation: Automation | undefined }) {
  const { t } = useTranslation();
  const { can } = useConsole();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const workspaceKey = useWorkspaceKey();
  const lists = useLists().data?.data ?? [];
  const templates = (useTemplates().data?.data ?? []).filter((item) => item.category === 'marketing');
  const senders = useSenders().data?.data ?? [];
  const eventNames = useEventNames().data?.data ?? [];
  const refs = {
    list: lists[0]?.id ?? '',
    template: templates[0]?.id ?? '',
    sender: (senders.find((s) => s.is_default) ?? senders[0])?.id ?? '',
  };
  const [draft, setDraft] = useState<Draft>(() => draftOf(automation, { kind: 'event', name: '' }));
  const [selected, setSelected] = useState<string | null>(null);
  const [newType, setNewType] = useState<NodeType>('wait');
  const [refreshKey, setRefreshKey] = useState(0);
  const writable = can('automations.write');
  const locked = !writable || automation?.status === 'active';

  const statsKey = useWorkspaceKey('automation-stats', automation?.id, refreshKey);
  const stats = useQuery({
    queryKey: statsKey,
    enabled: Boolean(automation),
    queryFn: () => api.request<AutomationStats>('GET', `/v1/automations/${automation?.id ?? ''}/stats`),
    refetchInterval: automation?.status === 'active' ? 10_000 : false,
  });

  const save = useMutation({
    mutationFn: () =>
      automation
        ? api.request<Automation>(
            'PATCH',
            `/v1/automations/${automation.id}`,
            // Ativa: só nome e descrição mudam (o resto exige pausar).
            automation.status === 'active'
              ? { name: draft.name, description: draft.description === '' ? null : draft.description }
              : bodyOf(draft),
          )
        : api.request<Automation>('POST', '/v1/automations', bodyOf(draft)),
    onSuccess: async (saved) => {
      await queryClient.invalidateQueries({ queryKey: workspaceKey });
      if (!automation) await navigate({ to: '/automations/$automationId', params: { automationId: saved.id } });
      else setDraft(draftOf(saved, saved.trigger));
    },
  });
  const setState = useMutation({
    mutationFn: (status: 'active' | 'paused') =>
      api.request<Automation>('PUT', `/v1/automations/${automation?.id ?? ''}/state`, { status }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: workspaceKey });
      setRefreshKey((n) => n + 1);
    },
  });
  const remove = useMutation({
    mutationFn: () => api.request('DELETE', `/v1/automations/${automation?.id ?? ''}`),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: workspaceKey });
      await navigate({ to: '/automations' });
    },
  });

  const setGraph = (graph: AutomationGraph) => {
    setDraft((current) => ({ ...current, graph }));
  };
  const selectedStep = draft.graph.nodes.find((step) => step.id === selected) ?? null;
  const addStep = () => {
    const id = newStepId(draft.graph, newType);
    const last = draft.graph.nodes.at(-1);
    const position = last?.position ? { x: last.position.x, y: last.position.y + 160 } : undefined;
    const step = { ...defaultStep(newType, id, refs), ...(position ? { position } : {}) };
    setGraph({ start: draft.graph.start ?? id, nodes: [...draft.graph.nodes, step] });
    setSelected(id);
  };
  const removeStep = (id: string) => {
    setGraph({
      start: draft.graph.start === id ? null : draft.graph.start,
      nodes: draft.graph.nodes
        .filter((step) => step.id !== id)
        .map((step) =>
          outputsOf(step).reduce(
            (acc, output) => (targetOf(acc, output) === id ? withTarget(acc, output, null) : acc),
            step,
          ),
        ),
    });
    setSelected(null);
  };
  const totals = stats.data?.journeys;

  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate();
      }}
    >
      {automation && (
        <Section>
          <div className="flex flex-wrap items-center gap-3">
            <Badge tone={STATUS_TONES[automation.status]}>{t(`automations.statuses.${automation.status}`)}</Badge>
            {writable && automation.status !== 'active' && (
              <Button
                disabled={setState.isPending}
                onClick={() => {
                  setState.mutate('active');
                }}
              >
                {automation.status === 'paused' ? t('automations.resume') : t('automations.activate')}
              </Button>
            )}
            {writable && automation.status === 'active' && (
              <Button
                variant="secondary"
                disabled={setState.isPending}
                onClick={() => {
                  setState.mutate('paused');
                }}
              >
                {t('automations.pause')}
              </Button>
            )}
            {totals && (
              <span className="text-sm text-slate-600" data-testid="automation-totals">
                {t('automations.totals', {
                  total: totals.total,
                  active: totals.active,
                  completed: totals.completed,
                  goal: totals.goal_reached,
                  failed: totals.failed,
                })}
              </span>
            )}
          </div>
          <p className="mt-2 text-xs text-slate-500">{t('automations.pauseHint')}</p>
          {automation.status === 'active' && writable && <Alert tone="info">{t('automations.editLocked')}</Alert>}
          <ErrorAlert error={setState.error} />
        </Section>
      )}
      <Section title={t('automations.settings')}>
        <div className="flex flex-col gap-4">
          <fieldset disabled={!writable} className="grid gap-3 md:grid-cols-2">
            <TextField
              label={t('automations.name')}
              required
              value={draft.name}
              onChange={(event) => {
                setDraft({ ...draft, name: event.target.value });
              }}
            />
            <TextField
              label={t('segments.description')}
              value={draft.description}
              onChange={(event) => {
                setDraft({ ...draft, description: event.target.value });
              }}
            />
          </fieldset>
          <TriggerEditor
            trigger={draft.trigger}
            disabled={locked}
            onChange={(trigger) => {
              setDraft({ ...draft, trigger });
            }}
          />
          <datalist id="argos-trigger-events">
            {eventNames.map((e) => (
              <option key={e.name} value={e.name} />
            ))}
          </datalist>
          <fieldset disabled={locked} className="grid gap-3 md:grid-cols-2">
            <SelectField
              label={t('automations.entryMode')}
              value={draft.entry_mode}
              onChange={(event) => {
                setDraft({ ...draft, entry_mode: event.target.value as 'once' | 'every' });
              }}
            >
              <option value="once">{t('automations.entryModes.once')}</option>
              <option value="every">{t('automations.entryModes.every')}</option>
            </SelectField>
            <TextField
              label={t('automations.goal')}
              list="argos-trigger-events"
              value={draft.goal_event}
              onChange={(event) => {
                setDraft({ ...draft, goal_event: event.target.value });
              }}
            />
          </fieldset>
          <fieldset disabled={locked} className="flex flex-col gap-3">
            <Checkbox
              label={t('automations.entryConditionsEnable')}
              checked={draft.entry_conditions !== null}
              onChange={(checked) => {
                setDraft({ ...draft, entry_conditions: checked ? EMPTY_GROUP : null });
              }}
            />
            {draft.entry_conditions && (
              <ConditionBuilder
                value={draft.entry_conditions}
                disabled={locked}
                onChange={(entry) => {
                  setDraft({ ...draft, entry_conditions: entry });
                }}
              />
            )}
          </fieldset>
        </div>
      </Section>
      <Section
        title={t('automations.canvas')}
        actions={
          !locked && (
            <div className="flex items-end gap-2">
              <SelectField
                label=""
                aria-label={t('automations.addStep')}
                value={newType}
                onChange={(event) => {
                  setNewType(event.target.value as NodeType);
                }}
              >
                {STEP_TYPES.map((type) => (
                  <option key={type} value={type}>
                    {t(`automations.steps.${type}`)}
                  </option>
                ))}
              </SelectField>
              <Button variant="secondary" onClick={addStep}>
                {t('automations.addStep')}
              </Button>
            </div>
          )
        }
      >
        <p className="mb-3 text-xs text-slate-500">{t('automations.canvasHint')}</p>
        <div className="grid gap-4 lg:grid-cols-[1fr_360px]">
          <Canvas
            graph={draft.graph}
            onChange={setGraph}
            stats={stats.data}
            selected={selected}
            onSelect={setSelected}
            locked={locked}
          />
          <div className="rounded-md border border-slate-200 p-3">
            {selectedStep ? (
              <StepEditor
                key={selectedStep.id}
                step={selectedStep}
                locked={locked}
                onChange={(next) => {
                  setGraph({ ...draft.graph, nodes: draft.graph.nodes.map((s) => (s.id === next.id ? next : s)) });
                }}
                onRemove={() => {
                  removeStep(selectedStep.id);
                }}
              />
            ) : (
              <p className="text-sm text-slate-500">{t('automations.canvasHint')}</p>
            )}
          </div>
        </div>
      </Section>
      <ErrorAlert error={save.error ?? remove.error} />
      {save.isSuccess && <Alert tone="success">{t('common.saved')}</Alert>}
      {writable && (
        <div className="flex gap-2">
          <Button type="submit" disabled={save.isPending}>
            {t('automations.save')}
          </Button>
          {automation && automation.status !== 'active' && (
            <ConfirmButton
              label={t('common.delete')}
              confirmLabel={t('common.confirmAction', { action: t('automations.deleteConfirm') })}
              onConfirm={() => {
                remove.mutate();
              }}
            />
          )}
        </div>
      )}
      {automation && <Journeys automationId={automation.id} refreshKey={refreshKey} />}
    </form>
  );
}

export function AutomationPage() {
  const { t } = useTranslation();
  const { automationId = 'new' } = useParams({ strict: false });
  const isNew = automationId === 'new';
  const key = useWorkspaceKey('automation', automationId);
  const automation = useQuery({
    queryKey: key,
    enabled: !isNew,
    queryFn: () => api.request<Automation>('GET', `/v1/automations/${automationId}`),
  });
  if (!isNew && !automation.data) return <ErrorAlert error={automation.error} />;
  return (
    <>
      <PageHeader title={isNew ? t('automations.new') : (automation.data?.name ?? '')} intro={t('automations.intro')} />
      <AutomationEditor
        key={`${automation.data?.id ?? 'new'}-${automation.data?.updated_at ?? ''}`}
        automation={automation.data}
      />
    </>
  );
}
