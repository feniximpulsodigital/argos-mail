import {
  closestCenter,
  DndContext,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core';
import {
  arrayMove,
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { Button, SelectField, TextAreaField, TextField } from '@argos/ui';
import { useTranslation } from 'react-i18next';
import type { Align, Block, LeafBlock, TemplateDocument } from '../sending-api.ts';

const newId = () => crypto.randomUUID().slice(0, 8);

export const DEFAULT_SETTINGS: TemplateDocument['settings'] = {
  background: '#f4f4f5',
  content_background: '#ffffff',
  text_color: '#1f2937',
  link_color: '#4f46e5',
  font_family: 'Helvetica, Arial, sans-serif',
  width: 600,
};

export function defaultDocument(): TemplateDocument {
  return {
    version: 1,
    settings: { ...DEFAULT_SETTINGS },
    blocks: [
      { type: 'heading', id: newId(), text: 'Olá, {{ contact.first_name }}!', level: 1, align: 'left' },
      { type: 'text', id: newId(), html: '<p>Escreva aqui a sua mensagem.</p>', align: 'left' },
      { type: 'button', id: newId(), text: 'Saiba mais', url: 'https://suaempresa.com.br', align: 'center' },
    ],
  };
}

export const DEFAULT_MJML = `<mjml>
  <mj-body background-color="#f4f4f5">
    <mj-section background-color="#ffffff">
      <mj-column>
        <mj-text font-size="20px" font-weight="bold">Olá, {{ contact.first_name }}!</mj-text>
        <mj-text>Escreva aqui a sua mensagem.</mj-text>
      </mj-column>
    </mj-section>
  </mj-body>
</mjml>`;

const BLOCK_TYPES: LeafBlock['type'][] = ['heading', 'text', 'button', 'image', 'divider', 'spacer', 'html', 'footer'];

function newBlock(type: LeafBlock['type']): LeafBlock {
  const id = newId();
  switch (type) {
    case 'heading':
      return { type, id, text: 'Novo título', level: 2, align: 'left' };
    case 'text':
      return { type, id, html: '<p>Novo parágrafo.</p>', align: 'left' };
    case 'button':
      return { type, id, text: 'Clique aqui', url: 'https://suaempresa.com.br', align: 'center' };
    case 'image':
      return { type, id, src: 'https://suaempresa.com.br/imagem.png', alt: '', align: 'center' };
    case 'divider':
      return { type, id };
    case 'spacer':
      return { type, id, height: 24 };
    case 'html':
      return { type, id, html: '<p></p>' };
    case 'footer':
      return { type, id, text: 'Você recebeu este email porque se cadastrou em nosso site.' };
  }
}

function AlignField({ value, onChange }: { value: Align; onChange: (value: Align) => void }) {
  const { t } = useTranslation();
  return (
    <SelectField
      label={t('templates.blockAlign')}
      value={value}
      onChange={(event) => {
        onChange(event.target.value as Align);
      }}
    >
      {(['left', 'center', 'right'] as const).map((align) => (
        <option key={align} value={align}>
          {t(`templates.align.${align}`)}
        </option>
      ))}
    </SelectField>
  );
}

function BlockFields({ block, onChange }: { block: Block; onChange: (block: Block) => void }) {
  const { t } = useTranslation();
  switch (block.type) {
    case 'heading':
      return (
        <div className="grid gap-2 md:grid-cols-[1fr_auto_auto]">
          <TextField
            label={t('templates.blockText')}
            value={block.text}
            onChange={(event) => {
              onChange({ ...block, text: event.target.value });
            }}
          />
          <SelectField
            label={t('templates.blockLevel')}
            value={String(block.level)}
            onChange={(event) => {
              onChange({ ...block, level: Number(event.target.value) });
            }}
          >
            {[1, 2, 3].map((level) => (
              <option key={level} value={level}>
                H{level}
              </option>
            ))}
          </SelectField>
          <AlignField
            value={block.align}
            onChange={(align) => {
              onChange({ ...block, align });
            }}
          />
        </div>
      );
    case 'text':
      return (
        <div className="grid gap-2">
          <TextAreaField
            label={t('templates.blockHtml')}
            rows={4}
            value={block.html}
            onChange={(event) => {
              onChange({ ...block, html: event.target.value });
            }}
          />
          <AlignField
            value={block.align}
            onChange={(align) => {
              onChange({ ...block, align });
            }}
          />
        </div>
      );
    case 'button':
      return (
        <div className="grid gap-2 md:grid-cols-2">
          <TextField
            label={t('templates.blockText')}
            value={block.text}
            onChange={(event) => {
              onChange({ ...block, text: event.target.value });
            }}
          />
          <TextField
            label={t('templates.blockUrl')}
            value={block.url}
            onChange={(event) => {
              onChange({ ...block, url: event.target.value });
            }}
          />
          <AlignField
            value={block.align}
            onChange={(align) => {
              onChange({ ...block, align });
            }}
          />
        </div>
      );
    case 'image':
      return (
        <div className="grid gap-2 md:grid-cols-2">
          <TextField
            label={t('templates.blockSrc')}
            value={block.src}
            onChange={(event) => {
              onChange({ ...block, src: event.target.value });
            }}
          />
          <TextField
            label={t('templates.blockAlt')}
            value={block.alt}
            onChange={(event) => {
              onChange({ ...block, alt: event.target.value });
            }}
          />
          <TextField
            label={t('templates.blockUrl')}
            value={block.href ?? ''}
            onChange={(event) => {
              const href = event.target.value;
              const { href: _old, ...rest } = block;
              onChange(href ? { ...rest, href } : rest);
            }}
          />
        </div>
      );
    case 'spacer':
      return (
        <TextField
          label={t('templates.blockHeight')}
          type="number"
          min={4}
          max={200}
          value={block.height}
          onChange={(event) => {
            onChange({ ...block, height: Number(event.target.value) || 24 });
          }}
        />
      );
    case 'html':
      return (
        <TextAreaField
          label={t('templates.blockHtml')}
          rows={5}
          className="font-mono"
          value={block.html}
          onChange={(event) => {
            onChange({ ...block, html: event.target.value });
          }}
        />
      );
    case 'footer':
      return (
        <TextAreaField
          label={t('templates.blockText')}
          rows={2}
          value={block.text}
          onChange={(event) => {
            onChange({ ...block, text: event.target.value });
          }}
        />
      );
    case 'divider':
      return null;
    case 'columns':
      return <p className="text-xs text-slate-500">{t('templates.columnsHint')}</p>;
  }
}

function SortableBlock({
  block,
  onChange,
  onRemove,
}: {
  block: Block;
  onChange: (block: Block) => void;
  onRemove: () => void;
}) {
  const { t } = useTranslation();
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: block.id });
  return (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      className={`rounded-md border bg-white p-3 ${isDragging ? 'border-brand-500 shadow-lg' : 'border-slate-200'}`}
      data-testid={`block-${block.type}`}
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        <button
          type="button"
          className="cursor-grab rounded px-2 py-1 text-slate-500 hover:bg-slate-100"
          aria-label={t('templates.moveHandle')}
          {...attributes}
          {...listeners}
        >
          ⋮⋮ <span className="text-xs font-semibold uppercase">{t(`templates.blockTypes.${block.type}`)}</span>
        </button>
        <Button variant="secondary" onClick={onRemove} aria-label={t('templates.removeBlock')}>
          ×
        </Button>
      </div>
      <BlockFields block={block} onChange={onChange} />
    </li>
  );
}

/** Editor visual: lista de blocos ordenável por arrastar (mouse, toque ou teclado). */
export function BlocksEditor({
  document,
  onChange,
}: {
  document: TemplateDocument;
  onChange: (document: TemplateDocument) => void;
}) {
  const { t } = useTranslation();
  const sensors = useSensors(
    useSensor(PointerSensor),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const setBlocks = (blocks: Block[]) => {
    onChange({ ...document, blocks });
  };
  const onDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const from = document.blocks.findIndex((b) => b.id === active.id);
    const to = document.blocks.findIndex((b) => b.id === over.id);
    if (from >= 0 && to >= 0) setBlocks(arrayMove(document.blocks, from, to));
  };
  return (
    <div className="flex flex-col gap-3">
      <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
        <SortableContext items={document.blocks.map((b) => b.id)} strategy={verticalListSortingStrategy}>
          <ul className="flex flex-col gap-2">
            {document.blocks.map((block, index) => (
              <SortableBlock
                key={block.id}
                block={block}
                onChange={(next) => {
                  setBlocks(document.blocks.map((b, i) => (i === index ? next : b)));
                }}
                onRemove={() => {
                  setBlocks(document.blocks.filter((_, i) => i !== index));
                }}
              />
            ))}
          </ul>
        </SortableContext>
      </DndContext>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium">{t('templates.addBlock')}:</span>
        {BLOCK_TYPES.map((type) => (
          <Button
            key={type}
            variant="secondary"
            onClick={() => {
              setBlocks([...document.blocks, newBlock(type)]);
            }}
          >
            + {t(`templates.blockTypes.${type}`)}
          </Button>
        ))}
      </div>
    </div>
  );
}
