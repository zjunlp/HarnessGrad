import { useRef, useState } from 'react';
import { FieldError } from '../../components/primitives/Feedback';
import { useI18n } from '../../core/preferences';
import type { FileDraft, FileRow } from './previewInput';

type FileProps = {
  id: string;
  busy: boolean;
  files?: FileDraft;
  onChange: (value?: FileDraft) => void;
  onReading: (value: boolean) => void;
};

function FileGroup({ id, busy, kind, rows, update, onReading }: Pick<FileProps, 'id' | 'busy' | 'onReading'> & {
  kind: keyof FileDraft; rows: FileRow[]; update: (rows: FileRow[]) => void;
}) {
  const { t } = useI18n();
  const picker = useRef<HTMLInputElement>(null);
  const [error, setError] = useState('');
  const input = kind === 'inputs';
  const title = input ? t('Input files', '输入文件') : t('Expected files', '预期文件');
  const prefix = id + '-' + kind;
  function edit(index: number, patch: Partial<FileRow>) {
    update(rows.map((row, i) => i === index ? { ...row, ...patch } : row));
  }
  async function read(files: File[]) {
    if (!files.length) return;
    onReading(true);
    setError('');
    try {
      const added = await Promise.all(files.map(async file => {
        const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await file.arrayBuffer());
        if (content.includes('\0')) throw new Error();
        return { name: file.name, content };
      }));
      update([...rows, ...added]);
    } catch {
      setError(t('Choose UTF-8 text files or paste the content.', '请使用 UTF-8 文本文件，或直接粘贴内容。'));
    } finally {
      onReading(false);
    }
  }
  return <div className="grid min-w-0 content-start gap-2" data-files={kind}>
    <div className="flex flex-wrap items-center gap-1">
      <h4 className="me-auto text-sm font-medium">{title}</h4>
      <input type="file" id={prefix + '-upload'} hidden multiple ref={picker} disabled={busy}
        accept=".txt,.md,.csv,.json,text/*,application/json" onChange={event => {
          const files = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = '';
          void read(files);
        }} />
      <button type="button" className="btn btn--sm" id={prefix + '-choose'} disabled={busy} onClick={() => picker.current?.click()}
        aria-label={t('Choose ', '选择') + title}>{t('Upload', '上传')}</button>
      <button type="button" className="btn btn--ghost btn--sm text-accent-ink" id={prefix + '-add'} disabled={busy}
        aria-label={t('Enter ', '手填') + title} onClick={() => { setError(''); update([...rows, { name: '', content: '' }]); }}>
        {t('Enter', '手填')}
      </button>
    </div>
    {rows.map(({ name, content }, i) => <div key={i} className="grid min-w-0 gap-1">
      <div className="flex min-w-0 items-center gap-1">
        <input type="text" id={prefix + '-name-' + i} className="input min-w-0 flex-1 font-mono text-sm" required
          placeholder={input ? 'input.csv' : 'result.csv'} spellCheck={false} autoComplete="off"
          value={name} readOnly={busy} aria-label={title + ' ' + (i + 1) + t(' path', ' 路径')}
          onChange={event => edit(i, { name: event.currentTarget.value })} />
        <button type="button" className="btn btn--sm btn--ghost text-muted" disabled={busy}
          aria-label={t('Remove ', '移除') + (name || title + ' ' + (i + 1))}
          onClick={() => update(rows.filter((_, index) => index !== i))}>×</button>
      </div>
      <textarea className="textarea min-w-0 font-mono text-xs/5" id={prefix + '-content-' + i} rows={3}
        spellCheck={false} value={content} readOnly={busy} aria-label={title + ' ' + (i + 1) + t(' contents', ' 内容')}
        placeholder={input ? t('File content', '输入文件的内容') : t('Expected file content', '期望生成的文件内容')}
        onChange={event => edit(i, { content: event.currentTarget.value })} />
    </div>)}
    <FieldError>{error}</FieldError>
  </div>;
}

export function FileFields({ id, busy, files, onChange, onReading }: FileProps) {
  const { t } = useI18n();
  if (!files) return <button type="button" className="btn btn--sm btn--ghost w-fit text-accent-ink" id={id + '-files'}
    disabled={busy} onClick={() => onChange({ inputs: [], outputs: [] })}>
    <span aria-hidden="true">+</span>{t('File task', '文件任务')}
  </button>;
  return <section className="grid min-w-0 gap-2 rounded-xl border border-line bg-inset p-3">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="text-sm font-semibold">{t('File task', '文件任务')}</h3>
      <button type="button" className="btn btn--ghost btn--sm text-muted" disabled={busy} onClick={() => onChange()}>
        {t('Remove files', '移除文件任务')}
      </button>
    </div>
    <p className="field__hint">{t('Input files are optional. Add the expected output files as UTF-8 text, CSV or JSON.',
      '输入文件选填。至少提供一个预期文件，支持 UTF-8 文本、CSV 和 JSON。')}</p>
    <div className="preview-file-columns">
      {(['inputs', 'outputs'] as const).map(kind => <FileGroup key={kind} id={id} busy={busy} kind={kind}
        rows={files[kind]} onReading={onReading} update={rows => onChange({ ...files, [kind]: rows })} />)}
    </div>
  </section>;
}

function downloadText(path: string, text: string) {
  const link = document.createElement('a');
  link.download = path.split(/[\\/]/).at(-1) || 'file.txt';
  link.href = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

export function FileContents({ files, label, actual = false }: {
  files?: Record<string, string>; label: string; actual?: boolean;
}) {
  const { t } = useI18n();
  if (!files || !Object.keys(files).length) return null;
  return <section className="mt-2 grid min-w-0 content-start gap-1.5" data-files={actual ? 'artifacts' : 'task'}>
    <h4 className="text-xs font-medium text-muted">{label}</h4>
    {Object.entries(files).map(([path, text], i) => <div key={path} className="preview-file-view">
      <details open={actual && i === 0}>
        <summary className="cursor-pointer font-mono text-sm text-accent-ink">{path}</summary>
        <pre className="mt-1 max-h-44 overflow-auto font-mono text-xs/5 whitespace-pre-wrap">{text || t('(Empty file)', '（空文件）')}</pre>
      </details>
      <button type="button" className="text-xs text-accent-ink hover:underline" aria-label={t('Download ', '下载 ') + path}
        data-download={path} onClick={() => downloadText(path, text)}>{t('Download', '下载')}</button>
    </div>)}
  </section>;
}
