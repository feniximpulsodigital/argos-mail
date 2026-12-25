/**
 * Painel do assistente (Argos IA), disponível em todas as telas do console. Manda junto o contexto
 * da tela atual (por exemplo, o template aberto). Ações sensíveis chegam como cartões: só executam
 * quando a pessoa clica em Confirmar.
 */
import { Alert, Badge, Button } from '@argos/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useRouterState } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { AiCard, AiConversation, AiConversationSummary, AiSettings, NeutralBlock } from './ai-api.ts';
import { api } from './api.ts';
import { ErrorAlert, problemMessage } from './components.tsx';
import { useWorkspaceKey } from './console-context.tsx';
import { formatDateTime } from './format.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ENTITY_TYPES: Record<string, string> = {
  contacts: 'contact',
  lists: 'list',
  templates: 'template',
  broadcasts: 'broadcast',
  segments: 'segment',
  automations: 'automation',
  messages: 'message',
};

/** Contexto da tela: caminho e, se houver, o registro aberto. */
function screenContext(pathname: string) {
  const [section, id] = pathname.split('/').filter(Boolean);
  const entity = section ? ENTITY_TYPES[section] : undefined;
  return {
    screen: pathname.slice(0, 100) || '/',
    ...(entity && id && UUID.test(id) ? { entity_type: entity, entity_id: id } : {}),
  };
}

function CardView({ card, conversationKey }: { card: AiCard; conversationKey: unknown[] }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const decide = useMutation({
    mutationFn: (confirm: boolean) =>
      api.request('POST', confirm ? `/v1/ai/confirmations/${card.id}` : `/v1/ai/confirmations/${card.id}/rejection`),
    onSettled: () => queryClient.invalidateQueries({ queryKey: conversationKey }),
  });
  const tone =
    card.state === 'pending'
      ? 'warning'
      : card.state === 'confirmed'
        ? 'success'
        : card.state === 'failed'
          ? 'error'
          : 'neutral';
  return (
    <div
      className="flex flex-col gap-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm"
      data-testid="ai-card"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium">{t(`assistant.actions.${card.action}`, card.action)}</span>
        <Badge tone={tone}>{t(`assistant.card.states.${card.state}`)}</Badge>
      </div>
      <p className="whitespace-pre-line">{card.summary}</p>
      {card.error && <p className="text-xs text-red-700">{card.error}</p>}
      {card.state === 'pending' && (
        <>
          <p className="text-xs text-slate-500">
            {t('assistant.card.expires', { time: formatDateTime(card.expires_at) })}
          </p>
          <ErrorAlert error={decide.error} />
          <div className="flex gap-2">
            <Button
              disabled={decide.isPending}
              onClick={() => {
                decide.mutate(true);
              }}
            >
              {t('assistant.card.confirm')}
            </Button>
            <Button
              variant="secondary"
              disabled={decide.isPending}
              onClick={() => {
                decide.mutate(false);
              }}
            >
              {t('assistant.card.reject')}
            </Button>
          </div>
        </>
      )}
    </div>
  );
}

function BlockView({
  block,
  cards,
  conversationKey,
}: {
  block: NeutralBlock;
  cards: AiCard[];
  conversationKey: unknown[];
}) {
  const { t } = useTranslation();
  switch (block.type) {
    case 'text':
      return <p className="whitespace-pre-wrap">{block.text}</p>;
    case 'tool_call':
      return <p className="text-xs text-slate-400">{t('assistant.toolCall', { name: block.name })}</p>;
    case 'tool_result':
      return block.is_error ? (
        <p className="text-xs text-red-600">{t('assistant.toolError', { name: block.name })}</p>
      ) : null;
    case 'confirmation': {
      const card = cards.find((item) => item.id === block.confirmation_id);
      return card ? <CardView card={card} conversationKey={conversationKey} /> : null;
    }
    case 'notice':
      return (
        <Alert tone={block.kind === 'error' || block.kind === 'refusal' ? 'error' : 'warning'}>{block.text}</Alert>
      );
  }
}

function Conversation({ id, onDeleted }: { id: string; onDeleted: () => void }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const key = useWorkspaceKey('ai-conversation', id);
  const listKey = useWorkspaceKey('ai-conversations');
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const [text, setText] = useState('');
  const [generate, setGenerate] = useState(false);
  const bottom = useRef<HTMLDivElement>(null);
  const conversation = useQuery({
    queryKey: key,
    queryFn: () => api.request<AiConversation>('GET', `/v1/ai/conversations/${id}`),
  });
  const send = useMutation({
    mutationFn: (message: string) =>
      api.request('POST', `/v1/ai/conversations/${id}/messages`, {
        text: message,
        task: generate ? 'generate' : 'chat',
        context: screenContext(pathname),
      }),
    onSuccess: () => {
      setText('');
    },
    onSettled: async () => {
      await queryClient.invalidateQueries({ queryKey: key });
      await queryClient.invalidateQueries({ queryKey: listKey });
    },
  });
  const remove = useMutation({
    mutationFn: () => api.request('DELETE', `/v1/ai/conversations/${id}`),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: listKey });
      onDeleted();
    },
  });
  const messages = conversation.data?.messages ?? [];
  useEffect(() => {
    bottom.current?.scrollIntoView({ block: 'end' });
  }, [messages.length, send.isPending]);

  const cards = conversation.data?.confirmations ?? [];
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4 text-sm">
        {messages.length === 0 && !send.isPending && <p className="text-slate-500">{t('assistant.empty')}</p>}
        {messages.map((message) => {
          const visible = message.content.filter((block) => block.type !== 'tool_result' || block.is_error);
          if (visible.length === 0) return null;
          return (
            <div
              key={message.id}
              className={
                message.role === 'user'
                  ? 'ml-8 self-end rounded-lg bg-brand-600 px-3 py-2 text-white'
                  : 'mr-4 flex flex-col gap-2'
              }
            >
              {message.role === 'user'
                ? message.content.map((block, index) =>
                    block.type === 'text' ? (
                      <p key={index} className="whitespace-pre-wrap">
                        {block.text.replace(/^\[Tela atual:[^\]]*\]\n/, '')}
                      </p>
                    ) : null,
                  )
                : visible.map((block, index) => (
                    <BlockView key={index} block={block} cards={cards} conversationKey={key} />
                  ))}
            </div>
          );
        })}
        {send.isPending && <p className="text-slate-400">{t('assistant.thinking')}</p>}
        {send.error && <Alert tone="error">{problemMessage(send.error, t('common.unexpectedError'))}</Alert>}
        <div ref={bottom} />
      </div>
      <form
        className="flex flex-col gap-2 border-t border-slate-200 p-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (text.trim()) send.mutate(text.trim());
        }}
      >
        <textarea
          className="min-h-20 rounded-md border border-slate-300 px-3 py-2 text-sm"
          aria-label={t('assistant.placeholder')}
          placeholder={t('assistant.placeholder')}
          value={text}
          maxLength={8000}
          onChange={(event) => {
            setText(event.target.value);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault();
              if (text.trim() && !send.isPending) send.mutate(text.trim());
            }
          }}
        />
        <div className="flex items-center justify-between gap-2">
          <label className="flex items-center gap-1 text-xs text-slate-500">
            <input
              type="checkbox"
              checked={generate}
              onChange={(event) => {
                setGenerate(event.target.checked);
              }}
            />
            {t('assistant.generate')}
          </label>
          <div className="flex gap-2">
            <Button
              variant="secondary"
              disabled={remove.isPending}
              onClick={() => {
                remove.mutate();
              }}
            >
              {t('assistant.deleteConversation')}
            </Button>
            <Button type="submit" disabled={send.isPending || !text.trim()}>
              {t('assistant.send')}
            </Button>
          </div>
        </div>
      </form>
    </div>
  );
}

function Panel({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const listKey = useWorkspaceKey('ai-conversations');
  const settings = useQuery({
    queryKey: useWorkspaceKey('ai-settings'),
    queryFn: () => api.request<AiSettings>('GET', '/v1/ai/settings'),
  });
  const list = useQuery({
    queryKey: listKey,
    queryFn: () => api.request<{ data: AiConversationSummary[] }>('GET', '/v1/ai/conversations'),
  });
  const [current, setCurrent] = useState<string | null>(null);
  const create = useMutation({
    mutationFn: () => api.request<{ id: string }>('POST', '/v1/ai/conversations', {}),
    onSuccess: async (data) => {
      setCurrent(data.id);
      await queryClient.invalidateQueries({ queryKey: listKey });
    },
  });
  const conversations = list.data?.data ?? [];
  const active = current ?? conversations[0]?.id ?? null;
  const ready =
    settings.data &&
    settings.data.plan_enabled &&
    settings.data.enabled &&
    settings.data.provider &&
    (settings.data.has_key || settings.data.provider === 'openai_compatible');

  return (
    <aside
      className="fixed inset-y-0 right-0 z-40 flex w-full max-w-md flex-col border-l border-slate-200 bg-white shadow-xl"
      aria-label={t('assistant.title')}
      data-testid="assistant-panel"
    >
      <div className="flex items-center justify-between gap-2 border-b border-slate-200 p-3">
        <p className="font-semibold text-brand-700">{t('assistant.title')}</p>
        <div className="flex gap-2">
          {ready && (
            <Button
              variant="secondary"
              disabled={create.isPending}
              onClick={() => {
                create.mutate();
              }}
            >
              {t('assistant.newConversation')}
            </Button>
          )}
          <Button variant="secondary" onClick={onClose}>
            {t('assistant.close')}
          </Button>
        </div>
      </div>
      {settings.error && (
        <div className="p-4">
          <ErrorAlert error={settings.error} />
        </div>
      )}
      {settings.data && !ready && (
        <div className="flex flex-col gap-3 p-4 text-sm">
          <p>{settings.data.plan_enabled ? t('assistant.notConfigured') : t('ai.planDisabled')}</p>
          {settings.data.plan_enabled && (
            <Link to="/ai" className="text-brand-700 underline" onClick={onClose}>
              {t('assistant.configure')}
            </Link>
          )}
        </div>
      )}
      {ready && conversations.length > 1 && (
        <label className="flex items-center gap-2 border-b border-slate-200 px-3 py-2 text-xs text-slate-500">
          {t('assistant.history')}
          <select
            className="flex-1 rounded-md border border-slate-300 px-2 py-1 text-sm text-slate-900"
            value={active ?? ''}
            onChange={(event) => {
              setCurrent(event.target.value);
            }}
          >
            {conversations.map((item) => (
              <option key={item.id} value={item.id}>
                {item.title}
              </option>
            ))}
          </select>
        </label>
      )}
      {ready && active && (
        <Conversation
          key={active}
          id={active}
          onDeleted={() => {
            setCurrent(null);
          }}
        />
      )}
      {ready && !active && (
        <div className="flex flex-col gap-3 p-4 text-sm">
          <p className="text-slate-500">{t('assistant.empty')}</p>
          <Button
            disabled={create.isPending}
            onClick={() => {
              create.mutate();
            }}
          >
            {t('assistant.newConversation')}
          </Button>
          <ErrorAlert error={create.error} />
        </div>
      )}
    </aside>
  );
}

/** Botão flutuante que abre o painel; o estado aberto/fechado fica só nesta aba. */
export function AssistantLauncher() {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  return (
    <>
      {!open && (
        <button
          type="button"
          className="fixed bottom-6 right-6 z-30 rounded-full bg-brand-600 px-5 py-3 text-sm font-medium text-white shadow-lg hover:bg-brand-700"
          onClick={() => {
            setOpen(true);
          }}
          data-testid="assistant-open"
        >
          {t('assistant.open')}
        </button>
      )}
      {open && (
        <Panel
          onClose={() => {
            setOpen(false);
          }}
        />
      )}
    </>
  );
}
