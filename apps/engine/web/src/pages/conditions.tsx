/**
 * Construtor visual de condições (segmentos, condições de entrada e passos das automações): uma árvore
 * de grupos E/OU com condições sobre campos, listas, atividade de email e eventos.
 */
import { Button, SelectField, TextField } from '@argos/ui';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { api, type CustomField, type MailingList, type Page } from '../api.ts';
import { Checkbox } from '../components.tsx';
import { useWorkspaceKey } from '../console-context.tsx';
import type {
  ConditionNode,
  EventCondition,
  EventName,
  FieldCondition,
  FieldType,
  GroupCondition,
} from '../intelligence-api.ts';
import type { Broadcast } from '../sending-api.ts';
import { useFields, useLists } from './contacts.tsx';

const STANDARD_FIELDS: [string, FieldType][] = [
  ['email', 'text'],
  ['first_name', 'text'],
  ['last_name', 'text'],
  ['phone', 'text'],
  ['external_id', 'text'],
  ['language', 'text'],
  ['timezone', 'text'],
  ['city', 'text'],
  ['state', 'text'],
  ['country', 'text'],
  ['created_at', 'date'],
  ['updated_at', 'date'],
];

const OPERATORS: Record<FieldType, string[]> = {
  text: [
    'equals',
    'not_equals',
    'contains',
    'not_contains',
    'starts_with',
    'ends_with',
    'in',
    'not_in',
    'is_set',
    'is_not_set',
  ],
  number: ['equals', 'not_equals', 'gt', 'gte', 'lt', 'lte', 'is_set', 'is_not_set'],
  date: ['on', 'before', 'after', 'in_last_days', 'not_in_last_days', 'in_next_days', 'is_set', 'is_not_set'],
  json: ['equals', 'not_equals', 'is_set', 'is_not_set'],
};
const PROPERTY_OPERATORS = ['equals', 'not_equals', 'contains', 'gt', 'gte', 'lt', 'lte', 'is_set', 'is_not_set'];
const DAY_OPERATORS = ['in_last_days', 'not_in_last_days', 'in_next_days'];
const NO_VALUE = ['is_set', 'is_not_set'];
const MAX_DEPTH = 4;

export function useEventNames() {
  const key = useWorkspaceKey('event-names');
  return useQuery({ queryKey: key, queryFn: () => api.request<{ data: EventName[] }>('GET', '/v1/event-names') });
}

function useBroadcastOptions() {
  const key = useWorkspaceKey('broadcasts', 'options');
  return useQuery({
    queryKey: key,
    queryFn: () => api.request<Page<Broadcast>>('GET', '/v1/broadcasts?limit=100'),
  });
}

interface Catalog {
  fields: { key: string; label: string; type: FieldType }[];
  lists: MailingList[];
  broadcasts: Broadcast[];
  eventNames: string[];
}

function useCatalog(): Catalog {
  const { t } = useTranslation();
  const fields = useFields();
  const lists = useLists();
  const broadcasts = useBroadcastOptions();
  const events = useEventNames();
  const custom = (fields.data?.data ?? []).map((f: CustomField) => ({
    key: `custom.${f.key}`,
    label: f.label,
    type: f.type,
  }));
  return {
    fields: [...STANDARD_FIELDS.map(([key, type]) => ({ key, label: t(`conditions.fields.${key}`), type })), ...custom],
    lists: lists.data?.data ?? [],
    broadcasts: broadcasts.data?.data ?? [],
    eventNames: (events.data?.data ?? []).map((e) => e.name),
  };
}

function asGroup(node: ConditionNode | null | undefined): GroupCondition {
  if (!node) return { type: 'group', operator: 'and', conditions: [] };
  return node.type === 'group' ? node : { type: 'group', operator: 'and', conditions: [node] };
}

/** Editor da árvore (a raiz é sempre um grupo). */
export function ConditionBuilder({
  value,
  onChange,
  disabled = false,
}: {
  value: ConditionNode | null | undefined;
  onChange: (next: GroupCondition) => void;
  disabled?: boolean;
}) {
  const catalog = useCatalog();
  return (
    <fieldset disabled={disabled} data-testid="condition-builder">
      <GroupEditor group={asGroup(value)} onChange={onChange} depth={1} catalog={catalog} />
      <datalist id="argos-event-names">
        {catalog.eventNames.map((name) => (
          <option key={name} value={name} />
        ))}
      </datalist>
    </fieldset>
  );
}

function defaultLeaf(type: ConditionNode['type'], catalog: Catalog): ConditionNode {
  switch (type) {
    case 'field':
      return { type: 'field', field: 'email', operator: 'contains', value: '' };
    case 'list':
      return { type: 'list', list_id: catalog.lists[0]?.id ?? '' };
    case 'email':
      return { type: 'email', action: 'opened', within_days: 30 };
    case 'event':
      return { type: 'event', name: catalog.eventNames[0] ?? '' };
    case 'group':
      return { type: 'group', operator: 'and', conditions: [] };
  }
}

function GroupEditor({
  group,
  onChange,
  onRemove,
  depth,
  catalog,
}: {
  group: GroupCondition;
  onChange: (next: GroupCondition) => void;
  onRemove?: () => void;
  depth: number;
  catalog: Catalog;
}) {
  const { t } = useTranslation();
  const setChild = (index: number, child: ConditionNode) => {
    onChange({ ...group, conditions: group.conditions.map((c, i) => (i === index ? child : c)) });
  };
  const removeChild = (index: number) => {
    onChange({ ...group, conditions: group.conditions.filter((_, i) => i !== index) });
  };
  return (
    <div
      className={`flex flex-col gap-3 rounded-md border p-3 ${depth > 1 ? 'border-dashed border-slate-300' : 'border-slate-200'}`}
    >
      <div className="flex flex-wrap items-end gap-3">
        <SelectField
          label={t('conditions.match')}
          value={group.operator}
          onChange={(event) => {
            onChange({ ...group, operator: event.target.value as 'and' | 'or' });
          }}
        >
          <option value="and">{t('conditions.all')}</option>
          <option value="or">{t('conditions.any')}</option>
        </SelectField>
        <Checkbox
          label={t('conditions.negateGroup')}
          checked={group.negate ?? false}
          onChange={(checked) => {
            onChange({ ...group, negate: checked });
          }}
        />
        {onRemove && (
          <Button variant="secondary" onClick={onRemove}>
            {t('conditions.remove')}
          </Button>
        )}
      </div>
      {group.conditions.length === 0 && <p className="text-sm text-slate-500">{t('conditions.empty')}</p>}
      {group.conditions.map((child, index) =>
        child.type === 'group' ? (
          <GroupEditor
            key={index}
            group={child}
            depth={depth + 1}
            catalog={catalog}
            onChange={(next) => {
              setChild(index, next);
            }}
            onRemove={() => {
              removeChild(index);
            }}
          />
        ) : (
          <LeafEditor
            key={index}
            node={child}
            catalog={catalog}
            onChange={(next) => {
              setChild(index, next);
            }}
            onRemove={() => {
              removeChild(index);
            }}
          />
        ),
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          variant="secondary"
          onClick={() => {
            onChange({ ...group, conditions: [...group.conditions, defaultLeaf('field', catalog)] });
          }}
        >
          {t('conditions.addCondition')}
        </Button>
        {depth < MAX_DEPTH && (
          <Button
            variant="secondary"
            onClick={() => {
              onChange({ ...group, conditions: [...group.conditions, defaultLeaf('group', catalog)] });
            }}
          >
            {t('conditions.addGroup')}
          </Button>
        )}
      </div>
    </div>
  );
}

function optionalDays(raw: string): number | undefined {
  const n = Number(raw);
  return raw.trim() === '' || !Number.isFinite(n) || n < 1 ? undefined : Math.floor(n);
}

function LeafEditor({
  node,
  onChange,
  onRemove,
  catalog,
}: {
  node: Exclude<ConditionNode, GroupCondition>;
  onChange: (next: ConditionNode) => void;
  onRemove: () => void;
  catalog: Catalog;
}) {
  const { t } = useTranslation();
  return (
    <div className="grid gap-3 rounded-md bg-slate-50 p-3 md:grid-cols-4" data-testid="condition">
      <SelectField
        label={t('conditions.type')}
        value={node.type}
        onChange={(event) => {
          onChange(defaultLeaf(event.target.value as ConditionNode['type'], catalog));
        }}
      >
        {(['field', 'list', 'email', 'event'] as const).map((type) => (
          <option key={type} value={type}>
            {t(`conditions.types.${type}`)}
          </option>
        ))}
      </SelectField>
      {node.type === 'field' && <FieldEditor node={node} onChange={onChange} catalog={catalog} />}
      {node.type === 'list' && (
        <>
          <SelectField
            label={t('conditions.list')}
            value={node.list_id}
            onChange={(event) => {
              onChange({ ...node, list_id: event.target.value });
            }}
          >
            {catalog.lists.map((list) => (
              <option key={list.id} value={list.id}>
                {list.name}
              </option>
            ))}
          </SelectField>
          <SelectField
            label={t('conditions.listStatus')}
            value={node.status ?? 'active'}
            onChange={(event) => {
              onChange({ ...node, status: event.target.value as NonNullable<typeof node.status> });
            }}
          >
            {(['active', 'pending', 'unsubscribed', 'bounced', 'complained'] as const).map((status) => (
              <option key={status} value={status}>
                {t(`subscriptionStatus.${status}`)}
              </option>
            ))}
          </SelectField>
          <Checkbox
            label={t('conditions.negate')}
            checked={node.negate ?? false}
            onChange={(checked) => {
              onChange({ ...node, negate: checked });
            }}
          />
        </>
      )}
      {node.type === 'email' && (
        <>
          <SelectField
            label={t('conditions.action')}
            value={node.action}
            onChange={(event) => {
              const action = event.target.value as typeof node.action;
              const { link_url: _link, ...rest } = node;
              onChange(action === 'clicked' ? { ...node, action } : { ...rest, action });
            }}
          >
            {(['received', 'opened', 'clicked'] as const).map((action) => (
              <option key={action} value={action}>
                {t(`conditions.actions.${action}`)}
              </option>
            ))}
          </SelectField>
          <SelectField
            label={t('conditions.broadcast')}
            value={node.broadcast_id ?? ''}
            onChange={(event) => {
              const { broadcast_id: _b, ...rest } = node;
              onChange(event.target.value === '' ? rest : { ...rest, broadcast_id: event.target.value });
            }}
          >
            <option value="">{t('conditions.anyBroadcast')}</option>
            {catalog.broadcasts.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
          </SelectField>
          <TextField
            label={t('conditions.withinDays')}
            type="number"
            min={1}
            value={node.within_days ?? ''}
            onChange={(event) => {
              const { within_days: _w, ...rest } = node;
              const days = optionalDays(event.target.value);
              onChange(days === undefined ? rest : { ...rest, within_days: days });
            }}
          />
          {node.action === 'clicked' && (
            <TextField
              label={t('conditions.link')}
              type="url"
              value={node.link_url ?? ''}
              onChange={(event) => {
                const { link_url: _l, ...rest } = node;
                onChange(event.target.value === '' ? rest : { ...rest, link_url: event.target.value });
              }}
            />
          )}
          <Checkbox
            label={t('conditions.negate')}
            checked={node.negate ?? false}
            onChange={(checked) => {
              onChange({ ...node, negate: checked });
            }}
          />
        </>
      )}
      {node.type === 'event' && <EventEditor node={node} onChange={onChange} />}
      <div className="flex items-end md:col-span-4 md:justify-end">
        <Button variant="secondary" onClick={onRemove}>
          {t('conditions.remove')}
        </Button>
      </div>
    </div>
  );
}

function FieldEditor({
  node,
  onChange,
  catalog,
}: {
  node: FieldCondition;
  onChange: (next: ConditionNode) => void;
  catalog: Catalog;
}) {
  const { t } = useTranslation();
  const type = catalog.fields.find((f) => f.key === node.field)?.type ?? 'text';
  const operators = OPERATORS[type];
  const base = { type: 'field' as const, field: node.field, operator: node.operator };
  return (
    <>
      <SelectField
        label={t('conditions.field')}
        value={node.field}
        onChange={(event) => {
          const nextType = catalog.fields.find((f) => f.key === event.target.value)?.type ?? 'text';
          onChange({
            type: 'field',
            field: event.target.value,
            operator: OPERATORS[nextType][0] ?? 'is_set',
            value: '',
          });
        }}
      >
        {catalog.fields.map((field) => (
          <option key={field.key} value={field.key}>
            {field.label}
          </option>
        ))}
      </SelectField>
      <SelectField
        label={t('conditions.operator')}
        value={node.operator}
        onChange={(event) => {
          const operator = event.target.value;
          if (NO_VALUE.includes(operator)) onChange({ ...base, operator });
          else if (DAY_OPERATORS.includes(operator)) onChange({ ...base, operator, days: node.days ?? 30 });
          else if (operator === 'in' || operator === 'not_in') onChange({ ...base, operator, value: [] });
          else onChange({ ...base, operator, value: type === 'number' ? 0 : '' });
        }}
      >
        {operators.map((op) => (
          <option key={op} value={op}>
            {t(`conditions.operators.${op}`)}
          </option>
        ))}
      </SelectField>
      {DAY_OPERATORS.includes(node.operator) ? (
        <TextField
          label={t('conditions.days')}
          type="number"
          min={1}
          value={node.days ?? ''}
          onChange={(event) => {
            onChange({ ...base, days: optionalDays(event.target.value) ?? 1 });
          }}
        />
      ) : NO_VALUE.includes(node.operator) ? null : node.operator === 'in' || node.operator === 'not_in' ? (
        <TextField
          label={t('conditions.valueList')}
          value={Array.isArray(node.value) ? node.value.join(', ') : ''}
          onChange={(event) => {
            onChange({
              ...base,
              value: event.target.value
                .split(',')
                .map((v) => v.trim())
                .filter((v) => v !== ''),
            });
          }}
        />
      ) : (
        <TextField
          label={t('conditions.value')}
          type={type === 'number' ? 'number' : type === 'date' ? 'date' : 'text'}
          value={typeof node.value === 'string' || typeof node.value === 'number' ? node.value : ''}
          onChange={(event) => {
            onChange({ ...base, value: type === 'number' ? Number(event.target.value) : event.target.value });
          }}
        />
      )}
    </>
  );
}

function EventEditor({ node, onChange }: { node: EventCondition; onChange: (next: ConditionNode) => void }) {
  const { t } = useTranslation();
  const properties = node.properties ?? [];
  const setProperties = (next: NonNullable<EventCondition['properties']>) => {
    const { properties: _p, ...rest } = node;
    onChange(next.length === 0 ? rest : { ...rest, properties: next });
  };
  return (
    <>
      <TextField
        label={t('conditions.eventName')}
        list="argos-event-names"
        value={node.name}
        onChange={(event) => {
          onChange({ ...node, name: event.target.value });
        }}
      />
      <TextField
        label={t('conditions.withinDays')}
        type="number"
        min={1}
        value={node.within_days ?? ''}
        onChange={(event) => {
          const { within_days: _w, ...rest } = node;
          const days = optionalDays(event.target.value);
          onChange(days === undefined ? rest : { ...rest, within_days: days });
        }}
      />
      <Checkbox
        label={t('conditions.negate')}
        checked={node.negate ?? false}
        onChange={(checked) => {
          onChange({ ...node, negate: checked });
        }}
      />
      <div className="grid gap-3 md:col-span-4 md:grid-cols-3">
        <SelectField
          label={t('conditions.aggregate')}
          value={node.aggregate?.fn ?? ''}
          onChange={(event) => {
            const { aggregate: _a, ...rest } = node;
            const fn = event.target.value;
            onChange(
              fn === ''
                ? rest
                : {
                    ...rest,
                    aggregate: { fn: fn as 'count' | 'sum_value', operator: 'gte', value: node.aggregate?.value ?? 1 },
                  },
            );
          }}
        >
          <option value="">{t('conditions.aggregateNone')}</option>
          <option value="count">{t('conditions.aggregateCount')}</option>
          <option value="sum_value">{t('conditions.aggregateSum')}</option>
        </SelectField>
        {node.aggregate && (
          <>
            <SelectField
              label={t('conditions.operator')}
              value={node.aggregate.operator}
              onChange={(event) => {
                if (!node.aggregate) return;
                onChange({
                  ...node,
                  aggregate: { ...node.aggregate, operator: event.target.value as 'gt' | 'gte' | 'eq' | 'lte' | 'lt' },
                });
              }}
            >
              {(['gte', 'gt', 'eq', 'lte', 'lt'] as const).map((op) => (
                <option key={op} value={op}>
                  {t(`conditions.operators.${op}`)}
                </option>
              ))}
            </SelectField>
            <TextField
              label={t('conditions.value')}
              type="number"
              min={0}
              value={node.aggregate.value}
              onChange={(event) => {
                if (!node.aggregate) return;
                onChange({
                  ...node,
                  aggregate: { ...node.aggregate, value: Math.max(0, Math.floor(Number(event.target.value))) },
                });
              }}
            />
          </>
        )}
      </div>
      <div className="flex flex-col gap-2 md:col-span-4">
        <span className="text-sm font-medium">{t('conditions.properties')}</span>
        {properties.map((property, index) => (
          <div key={index} className="grid gap-2 md:grid-cols-4">
            <TextField
              label={t('conditions.propertyPath')}
              value={property.path}
              onChange={(event) => {
                setProperties(properties.map((p, i) => (i === index ? { ...p, path: event.target.value } : p)));
              }}
            />
            <SelectField
              label={t('conditions.operator')}
              value={property.operator}
              onChange={(event) => {
                setProperties(properties.map((p, i) => (i === index ? { ...p, operator: event.target.value } : p)));
              }}
            >
              {PROPERTY_OPERATORS.map((op) => (
                <option key={op} value={op}>
                  {t(`conditions.operators.${op}`)}
                </option>
              ))}
            </SelectField>
            {!NO_VALUE.includes(property.operator) && (
              <TextField
                label={t('conditions.value')}
                value={property.value ?? ''}
                onChange={(event) => {
                  const raw = event.target.value;
                  const numeric = ['gt', 'gte', 'lt', 'lte'].includes(property.operator);
                  setProperties(
                    properties.map((p, i) => (i === index ? { ...p, value: numeric ? Number(raw) : raw } : p)),
                  );
                }}
              />
            )}
            <div className="flex items-end">
              <Button
                variant="secondary"
                onClick={() => {
                  setProperties(properties.filter((_, i) => i !== index));
                }}
              >
                {t('conditions.remove')}
              </Button>
            </div>
          </div>
        ))}
        <div>
          <Button
            variant="secondary"
            onClick={() => {
              setProperties([...properties, { path: '', operator: 'equals', value: '' }]);
            }}
          >
            {t('conditions.addProperty')}
          </Button>
        </div>
      </div>
    </>
  );
}
