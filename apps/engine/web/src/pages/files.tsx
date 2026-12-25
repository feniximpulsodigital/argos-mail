import { Alert, Button, TextField } from '@argos/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api.ts';
import { Cell, ConfirmButton, Empty, ErrorAlert, PageHeader, Section, Table, UsageBar } from '../components.tsx';
import { useConsole, useWorkspaceKey } from '../console-context.tsx';
import type { FileList, StoredFile, UploadTicket } from '../ecosystem-api.ts';
import { formatDateTime } from '../format.ts';

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function CopyLink({ url }: { url: string }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  return (
    <Button
      variant="secondary"
      onClick={() => {
        void navigator.clipboard.writeText(url).then(() => {
          setCopied(true);
        });
      }}
    >
      {copied ? t('files.copied') : t('files.copyLink')}
    </Button>
  );
}

/** Upload direto no bucket: pede a URL assinada, envia o arquivo e confirma. */
async function uploadFile(file: File): Promise<StoredFile> {
  const ticket = await api.request<UploadTicket>('POST', '/v1/files', {
    name: file.name,
    content_type: file.type || 'application/octet-stream',
    size_bytes: file.size,
  });
  const response = await fetch(ticket.upload.url, {
    method: ticket.upload.method,
    headers: ticket.upload.headers,
    body: file,
  });
  if (!response.ok) throw new Error('upload');
  return api.request<StoredFile>('POST', `/v1/files/${ticket.file.id}/confirmation`);
}

export function FilesPage() {
  const { t } = useTranslation();
  const { can } = useConsole();
  const queryClient = useQueryClient();
  const [search, setSearch] = useState('');
  const key = useWorkspaceKey('files', search);
  const input = useRef<HTMLInputElement>(null);
  const files = useQuery({
    queryKey: key,
    queryFn: () =>
      api.request<FileList>('GET', `/v1/files?limit=200${search ? `&q=${encodeURIComponent(search)}` : ''}`),
  });
  const [uploading, setUploading] = useState<string | null>(null);
  const upload = useMutation({
    mutationFn: async (file: File) => {
      setUploading(file.name);
      try {
        return await uploadFile(file);
      } finally {
        setUploading(null);
      }
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: withoutSearch(key) }),
  });
  const remove = useMutation({
    mutationFn: (id: string) => api.request('DELETE', `/v1/files/${id}`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: withoutSearch(key) }),
  });
  const storage = files.data?.storage;
  const rows = files.data?.data ?? [];
  const uploadError =
    upload.error instanceof Error && upload.error.message === 'upload'
      ? new Error(t('files.uploadFailed'))
      : upload.error;
  return (
    <>
      <PageHeader
        title={t('files.title')}
        intro={t('files.intro')}
        actions={
          can('templates.write') &&
          storage?.enabled && (
            <>
              <input
                ref={input}
                type="file"
                className="hidden"
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  if (file) upload.mutate(file);
                  event.target.value = '';
                }}
              />
              <Button
                disabled={upload.isPending}
                onClick={() => {
                  input.current?.click();
                }}
              >
                {t('files.upload')}
              </Button>
            </>
          )
        }
      />
      <div className="flex flex-col gap-4">
        {storage && !storage.enabled && <Alert tone="info">{t('files.disabled')}</Alert>}
        {uploading && <Alert tone="info">{t('files.uploading', { name: uploading })}</Alert>}
        <ErrorAlert error={files.error ?? uploadError ?? remove.error} />
        {storage?.enabled && (
          <Section>
            <UsageBar
              label={t('files.usage')}
              used={Math.round(storage.used_bytes / 1024 / 1024)}
              limit={storage.limit_bytes === null ? null : Math.round(storage.limit_bytes / 1024 / 1024)}
            />
          </Section>
        )}
        <Section>
          <div className="mb-3 max-w-sm">
            <TextField
              label={t('files.search')}
              value={search}
              onChange={(event) => {
                setSearch(event.target.value);
              }}
            />
          </div>
          <Table
            head={[t('files.name'), t('files.type'), t('files.size'), t('files.created'), '']}
            empty={files.isSuccess && rows.length === 0 && <Empty>{t('files.empty')}</Empty>}
          >
            {rows.map((file) => (
              <tr key={file.id}>
                <Cell>
                  <a className="text-brand-700 underline" href={file.url} target="_blank" rel="noreferrer">
                    {file.name}
                  </a>
                </Cell>
                <Cell>{file.content_type}</Cell>
                <Cell>{formatSize(file.size_bytes)}</Cell>
                <Cell>{formatDateTime(file.created_at)}</Cell>
                <Cell>
                  <div className="flex flex-wrap gap-2">
                    <CopyLink url={file.url} />
                    {can('templates.write') && (
                      <ConfirmButton
                        label={t('files.remove')}
                        busy={remove.isPending}
                        onConfirm={() => {
                          remove.mutate(file.id);
                        }}
                      />
                    )}
                  </div>
                </Cell>
              </tr>
            ))}
          </Table>
        </Section>
      </div>
    </>
  );
}

/** Chave sem o termo de busca, para invalidar todas as buscas de uma vez. */
function withoutSearch(key: unknown[]): unknown[] {
  return key.slice(0, -1);
}
