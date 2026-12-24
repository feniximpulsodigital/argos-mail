import { Alert, Badge, Button, SelectField, TextAreaField, TextField } from '@argos/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api.ts';
import { Cell, ConfirmButton, Empty, ErrorAlert, PageHeader, Section, Table } from '../components.tsx';
import { useConsole, useWorkspaceKey } from '../console-context.tsx';
import { formatDateTime } from '../format.ts';
import type {
  TemplateCategory,
  TemplateDetail,
  TemplateDocument,
  TemplateEditorMode,
  TemplatePreview,
  TemplateSummary,
} from '../sending-api.ts';
import { useSenders } from './senders.tsx';
import { BlocksEditor, DEFAULT_MJML, defaultDocument } from './template-blocks.tsx';

const CATEGORIES: TemplateCategory[] = ['marketing', 'transactional', 'system'];
const LIQUID_EXAMPLE = '{{ contact.first_name }}';

export function useTemplates() {
  const key = useWorkspaceKey('templates');
  return useQuery({
    queryKey: key,
    queryFn: () => api.request<{ data: TemplateSummary[] }>('GET', '/v1/templates'),
  });
}

export function TemplatesPage() {
  const { t } = useTranslation();
  const { can } = useConsole();
  const [category, setCategory] = useState<TemplateCategory | ''>('');
  const [search, setSearch] = useState('');
  const [q, setQ] = useState('');
  const key = useWorkspaceKey('templates', category, q);
  const templates = useQuery({
    queryKey: key,
    queryFn: () => {
      const params = new URLSearchParams();
      if (category) params.set('category', category);
      if (q) params.set('q', q);
      return api.request<{ data: TemplateSummary[] }>('GET', `/v1/templates?${params.toString()}`);
    },
  });
  const rows = templates.data?.data ?? [];
  return (
    <>
      <PageHeader
        title={t('templates.title')}
        intro={t('templates.intro', { example: LIQUID_EXAMPLE, interpolation: { escapeValue: false } })}
        actions={
          can('templates.write') && (
            <Link to="/templates/$templateId" params={{ templateId: 'new' }}>
              <Button>{t('templates.new')}</Button>
            </Link>
          )
        }
      />
      <Section>
        <form
          className="mb-4 flex flex-wrap items-end gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            setQ(search.trim());
          }}
        >
          <TextField
            label={t('templates.search')}
            value={search}
            onChange={(event) => {
              setSearch(event.target.value);
            }}
          />
          <SelectField
            label={t('templates.category')}
            value={category}
            onChange={(event) => {
              setCategory(event.target.value as TemplateCategory | '');
            }}
          >
            <option value="">{t('templates.all')}</option>
            {CATEGORIES.map((item) => (
              <option key={item} value={item}>
                {t(`templates.categories.${item}`)}
              </option>
            ))}
          </SelectField>
          <Button type="submit" variant="secondary">
            {t('templates.search')}
          </Button>
        </form>
        <ErrorAlert error={templates.error} />
        <Table
          head={[t('templates.name'), t('templates.category'), t('templates.versions'), t('templates.updatedAtHead')]}
          empty={rows.length === 0 ? <Empty>{t('templates.empty')}</Empty> : undefined}
        >
          {rows.map((row) => (
            <tr key={row.id} className="border-b border-slate-100">
              <Cell>
                <Link
                  to="/templates/$templateId"
                  params={{ templateId: row.id }}
                  className="font-medium text-brand-700 hover:underline"
                >
                  {row.name}
                </Link>
              </Cell>
              <Cell>
                <Badge tone="neutral">{t(`templates.categories.${row.category}`)}</Badge>
              </Cell>
              <Cell>{t('templates.version', { version: row.current_version })}</Cell>
              <Cell>{formatDateTime(row.updated_at)}</Cell>
            </tr>
          ))}
        </Table>
      </Section>
    </>
  );
}

interface Draft {
  name: string;
  category: TemplateCategory;
  subject: string;
  preheader: string;
  editor: TemplateEditorMode;
  document: TemplateDocument;
  mjml: string;
  text: string;
}

function draftOf(detail: TemplateDetail | undefined): Draft {
  return {
    name: detail?.name ?? '',
    category: detail?.category ?? 'marketing',
    subject: detail?.subject ?? '',
    preheader: detail?.preheader ?? '',
    editor: detail?.editor ?? 'blocks',
    document: detail?.document ?? defaultDocument(),
    mjml: detail?.mjml ?? DEFAULT_MJML,
    text: detail?.text ?? '',
  };
}

function contentOf(draft: Draft, subject: string) {
  return {
    subject,
    preheader: draft.preheader,
    editor: draft.editor,
    ...(draft.editor === 'blocks' ? { document: draft.document } : { mjml: draft.mjml }),
    text: draft.text.trim() === '' ? null : draft.text,
  };
}

/** Atrasa um valor (prévia sem uma chamada por tecla). */
function useDebounced<T>(value: T, delayMs: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebounced(value);
    }, delayMs);
    return () => {
      window.clearTimeout(timer);
    };
  }, [value, delayMs]);
  return debounced;
}

function PreviewPane({ draft }: { draft: Draft }) {
  const { t } = useTranslation();
  const [device, setDevice] = useState<'desktop' | 'mobile'>('desktop');
  const content = useDebounced(
    JSON.stringify(contentOf(draft, draft.subject.trim() === '' ? t('templates.noSubject') : draft.subject)),
    500,
  );
  const preview = useQuery({
    queryKey: ['template-preview', content],
    queryFn: () =>
      api.request<TemplatePreview>('POST', '/v1/template-previews', { content: JSON.parse(content) as unknown }),
    placeholderData: (previous) => previous,
  });
  const data = preview.data;
  return (
    <Section
      title={t('templates.preview')}
      actions={
        <div className="flex gap-1">
          {(['desktop', 'mobile'] as const).map((item) => (
            <Button
              key={item}
              variant={device === item ? 'primary' : 'secondary'}
              onClick={() => {
                setDevice(item);
              }}
            >
              {t(`templates.${item}`)}
            </Button>
          ))}
        </div>
      }
    >
      <ErrorAlert error={preview.error} />
      {data && !data.ok && (
        <Alert tone="error">
          <p className="font-medium">{t('templates.previewErrors')}</p>
          <ul className="mt-1 list-disc pl-5" data-testid="template-errors">
            {data.errors.map((error, index) => (
              <li key={index}>
                [{error.part}
                {error.line ? `:${String(error.line)}` : ''}] {error.message}
              </li>
            ))}
          </ul>
        </Alert>
      )}
      {data?.subject && (
        <p className="mb-2 text-sm">
          <span className="text-slate-500">{t('templates.subject')}:</span> {data.subject}
        </p>
      )}
      <div className="flex justify-center rounded-md bg-slate-100 p-3">
        <iframe
          title={t('templates.preview')}
          sandbox=""
          srcDoc={data?.html ?? ''}
          style={{ width: device === 'desktop' ? 640 : 375 }}
          className="h-[640px] max-w-full rounded border border-slate-200 bg-white"
        />
      </div>
    </Section>
  );
}

function AppearanceFields({ draft, onChange }: { draft: Draft; onChange: (draft: Draft) => void }) {
  const { t } = useTranslation();
  const settings = draft.document.settings;
  const fields = [
    ['background', 'templates.background'],
    ['content_background', 'templates.contentBackground'],
    ['text_color', 'templates.textColor'],
    ['link_color', 'templates.linkColor'],
  ] as const;
  return (
    <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
      {fields.map(([field, label]) => (
        <label key={field} className="flex flex-col gap-1 text-sm">
          <span className="font-medium">{t(label)}</span>
          <input
            type="color"
            className="h-9 w-full rounded border border-slate-300"
            value={settings[field]}
            onChange={(event) => {
              onChange({
                ...draft,
                document: { ...draft.document, settings: { ...settings, [field]: event.target.value } },
              });
            }}
          />
        </label>
      ))}
    </div>
  );
}

function TestSend({ templateId }: { templateId: string }) {
  const { t } = useTranslation();
  const senders = useSenders();
  const list = senders.data?.data ?? [];
  const [senderId, setSenderId] = useState('');
  const [to, setTo] = useState('');
  const send = useMutation({
    mutationFn: () =>
      api.request('POST', `/v1/templates/${templateId}/test-sends`, {
        sender_id: senderId === '' ? (list.find((s) => s.is_default) ?? list[0])?.id : senderId,
        to: to
          .split(/[,;\s]+/)
          .map((item) => item.trim())
          .filter(Boolean),
      }),
  });
  if (list.length === 0) return <p className="text-sm text-slate-500">{t('templates.needsSender')}</p>;
  return (
    <form
      className="flex flex-wrap items-end gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        send.mutate();
      }}
    >
      <SelectField
        label={t('templates.testSender')}
        value={senderId}
        onChange={(event) => {
          setSenderId(event.target.value);
        }}
      >
        {list.map((sender) => (
          <option key={sender.id} value={sender.id}>
            {sender.name} &lt;{sender.email}&gt;
          </option>
        ))}
      </SelectField>
      <TextField
        label={t('templates.testTo')}
        type="text"
        required
        placeholder="voce@suaempresa.com.br"
        value={to}
        onChange={(event) => {
          setTo(event.target.value);
        }}
      />
      <Button type="submit" variant="secondary" disabled={send.isPending}>
        {t('templates.testSend')}
      </Button>
      {send.isSuccess && <Alert tone="success">{t('templates.testSent')}</Alert>}
      <ErrorAlert error={send.error} />
    </form>
  );
}

function Versions({ templateId }: { templateId: string }) {
  const { t } = useTranslation();
  const key = useWorkspaceKey('template-versions', templateId);
  const versions = useQuery({
    queryKey: key,
    queryFn: () =>
      api.request<{ data: { version: number; subject: string; editor: TemplateEditorMode; created_at: string }[] }>(
        'GET',
        `/v1/templates/${templateId}/versions`,
      ),
  });
  return (
    <Table head={[t('templates.versions'), t('templates.subject'), t('templates.updatedAtHead')]}>
      {(versions.data?.data ?? []).map((row) => (
        <tr key={row.version} className="border-b border-slate-100">
          <Cell>{t('templates.version', { version: row.version })}</Cell>
          <Cell>{row.subject}</Cell>
          <Cell>{formatDateTime(row.created_at)}</Cell>
        </tr>
      ))}
    </Table>
  );
}

function TemplateEditor({ detail }: { detail: TemplateDetail | undefined }) {
  const { t } = useTranslation();
  const { can } = useConsole();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  /** Prefixo das consultas do workspace: invalida a lista, o detalhe e as versões. */
  const workspaceKey = useWorkspaceKey();
  const [draft, setDraft] = useState<Draft>(() => draftOf(detail));
  const canWrite = can('templates.write');
  const save = useMutation({
    mutationFn: () => {
      const content = contentOf(draft, draft.subject);
      return detail
        ? api.request<TemplateDetail>('PUT', `/v1/templates/${detail.id}`, { name: draft.name, ...content })
        : api.request<TemplateDetail>('POST', '/v1/templates', {
            name: draft.name,
            category: draft.category,
            ...content,
          });
    },
    onSuccess: async (saved) => {
      await queryClient.invalidateQueries({ queryKey: workspaceKey });
      if (!detail) await navigate({ to: '/templates/$templateId', params: { templateId: saved.id } });
    },
  });
  const remove = useMutation({
    mutationFn: () => api.request('DELETE', `/v1/templates/${detail?.id ?? ''}`),
    onSuccess: () => navigate({ to: '/templates' }),
  });
  return (
    <>
      <PageHeader
        title={detail ? detail.name : t('templates.new')}
        intro={detail ? t('templates.version', { version: detail.current_version }) : undefined}
        actions={
          <>
            <Link to="/templates">
              <Button variant="secondary">{t('common.back')}</Button>
            </Link>
            {detail && canWrite && (
              <ConfirmButton
                label={t('templates.remove')}
                busy={remove.isPending}
                onConfirm={() => {
                  remove.mutate();
                }}
              />
            )}
          </>
        }
      />
      <ErrorAlert error={remove.error} />
      <div className="grid gap-4 xl:grid-cols-2">
        <div className="flex flex-col gap-4">
          <Section>
            <form
              className="flex flex-col gap-3"
              onSubmit={(event) => {
                event.preventDefault();
                save.mutate();
              }}
            >
              <div className="grid gap-3 md:grid-cols-2">
                <TextField
                  label={t('templates.name')}
                  required
                  value={draft.name}
                  onChange={(event) => {
                    setDraft({ ...draft, name: event.target.value });
                  }}
                />
                <SelectField
                  label={t('templates.category')}
                  value={draft.category}
                  disabled={detail !== undefined}
                  onChange={(event) => {
                    setDraft({ ...draft, category: event.target.value as TemplateCategory });
                  }}
                >
                  {CATEGORIES.map((item) => (
                    <option key={item} value={item}>
                      {t(`templates.categories.${item}`)}
                    </option>
                  ))}
                </SelectField>
              </div>
              <TextField
                label={t('templates.subject')}
                required
                value={draft.subject}
                onChange={(event) => {
                  setDraft({ ...draft, subject: event.target.value });
                }}
              />
              <TextField
                label={t('templates.preheader')}
                hint={t('templates.preheaderHint')}
                value={draft.preheader}
                onChange={(event) => {
                  setDraft({ ...draft, preheader: event.target.value });
                }}
              />
              <p className="text-xs text-slate-500">
                {t('templates.variablesHint', {
                  contact: '{{ contact.email }}',
                  data: '{{ data.pedido }}',
                  workspace: '{{ workspace.name }}',
                  interpolation: { escapeValue: false },
                })}
              </p>
              <SelectField
                label={t('templates.editorMode')}
                value={draft.editor}
                onChange={(event) => {
                  setDraft({ ...draft, editor: event.target.value as TemplateEditorMode });
                }}
              >
                <option value="blocks">{t('templates.modeBlocks')}</option>
                <option value="mjml">{t('templates.modeMjml')}</option>
              </SelectField>
              {draft.editor === 'blocks' ? (
                <>
                  <AppearanceFields draft={draft} onChange={setDraft} />
                  <BlocksEditor
                    document={draft.document}
                    onChange={(document) => {
                      setDraft({ ...draft, document });
                    }}
                  />
                </>
              ) : (
                <TextAreaField
                  label={t('templates.mjml')}
                  rows={20}
                  className="font-mono text-xs"
                  spellCheck={false}
                  value={draft.mjml}
                  onChange={(event) => {
                    setDraft({ ...draft, mjml: event.target.value });
                  }}
                />
              )}
              <TextAreaField
                label={t('templates.plainText')}
                hint={t('templates.plainTextHint')}
                rows={4}
                value={draft.text}
                onChange={(event) => {
                  setDraft({ ...draft, text: event.target.value });
                }}
              />
              {canWrite && (
                <div className="flex items-center gap-3">
                  <Button type="submit" disabled={save.isPending}>
                    {t('templates.save')}
                  </Button>
                  {save.isSuccess && (
                    <Alert tone="success">{t('templates.saved', { version: save.data.current_version })}</Alert>
                  )}
                </div>
              )}
              <ErrorAlert error={save.error} />
            </form>
          </Section>
          {detail && (
            <>
              {canWrite && (
                <Section title={t('templates.testSend')}>
                  <TestSend templateId={detail.id} />
                </Section>
              )}
              <Section title={t('templates.versions')}>
                <Versions templateId={detail.id} />
              </Section>
            </>
          )}
        </div>
        <PreviewPane draft={draft} />
      </div>
    </>
  );
}

export function TemplateEditorPage() {
  const { templateId = 'new' } = useParams({ strict: false });
  const key = useWorkspaceKey('template', templateId);
  const detail = useQuery({
    queryKey: key,
    enabled: templateId !== 'new',
    queryFn: () => api.request<TemplateDetail>('GET', `/v1/templates/${templateId}`),
  });
  if (templateId === 'new') return <TemplateEditor key="new" detail={undefined} />;
  if (!detail.data) return <ErrorAlert error={detail.error} />;
  return <TemplateEditor key={detail.data.id} detail={detail.data} />;
}
