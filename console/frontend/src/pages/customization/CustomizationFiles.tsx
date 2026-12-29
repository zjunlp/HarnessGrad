import { useRef, useState } from 'react';
import { FieldError } from '../../components/primitives/Feedback';
import Select from '../../components/primitives/Select';
import { useI18n } from '../../core/preferences';
import type { FileEvaluator, FileTask } from '../../../../../customization/contract';
import { updateTask, type FileDraft, type FileRow } from './customizationInput';
import { byteCount, changeFileMode, comparisonMode, downloadFile, readUpload } from './fileTransport';

type FileProps = {
  id: string;
  busy: boolean;
  files?: FileDraft;
  onChange: (value?: FileDraft) => void;
  onReading: (value: boolean) => void;
};

function RuleSummary({ rule }: { rule: FileEvaluator }) {
  const { t } = useI18n();
  if (rule.kind === 'bytes') return t('Exact bytes', '逐字节比对');
  if (rule.kind === 'text') return t('Exact text', '逐字比对');
  if (rule.kind !== 'csv' && rule.kind !== 'json') return null;
  return [
    rule.kind.toUpperCase(),
    rule.key ? t('Key ', '主键 ') + rule.key : t('In order', '按顺序'),
    rule.absoluteTolerance !== undefined && t('Absolute ', '绝对容差 ') + rule.absoluteTolerance,
    rule.relativeTolerance !== undefined && t('Relative ', '相对容差 ') + rule.relativeTolerance,
  ].filter(Boolean).join('  ');
}

function RuleFields({ row, id, title, input, busy, update, setError }: {
  row: FileRow; id: string; title: string; input: boolean; busy: boolean;
  update: (patch: Partial<FileRow>) => void; setError: (value: string) => void;
}) {
  const { t } = useI18n();
  const mode = input ? (row.encoding ? 'bytes' : 'text') : comparisonMode(row);
  const rule = row.evaluator;
  const structured = rule?.kind === 'csv' || rule?.kind === 'json' ? rule : undefined;
  const choice = input ? t('Format', '文件类型') : t('Compare', '判定方式');
  const options = [
    { value: 'text', label: input ? t('UTF-8 text', 'UTF-8 文本') : t('Exact text', '逐字比对') },
    ...(!input ? [{ value: 'csv', label: 'CSV' }, { value: 'json', label: 'JSON' }] : []),
    { value: 'bytes', label: input ? t('Binary', '二进制') : t('Exact bytes', '逐字节比对') },
  ];
  return <>
    <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted">
      <label htmlFor={id + '-mode'}>{choice}</label>
      <Select id={id + '-mode'} value={mode} options={options} disabled={busy} aria-label={title + ' ' + choice}
        className="input min-w-0 flex-1 text-xs" onValueChange={kind => {
          setError('');
          try { update(changeFileMode(row, kind as FileEvaluator['kind'], input)); }
          catch { setError(t('This file cannot be decoded as UTF-8. Keep the binary format.', '此文件无法按 UTF-8 解码，请保留二进制格式。')); }
        }} />
    </div>
    {!input && (mode === 'csv' || mode === 'json') && <details className="text-xs text-muted">
      <summary className="cursor-pointer break-words text-accent-ink">
        {structured ? <RuleSummary rule={structured} /> : t('Primary key and tolerances (optional)', '主键和数值容差（选填）')}
      </summary>
      <div className="mt-2 grid gap-2">
        <label className="grid gap-1">{t('Unique key to ignore row order', '按唯一主键忽略行序')}
          <input className="input min-w-0 text-xs" id={id + '-key'} autoComplete="off" spellCheck={false}
            placeholder={mode === 'csv' ? t('Column name', 'CSV 列名') : t('Field in the top-level array', '顶层对象数组中的字段名')}
            value={structured?.key ?? ''} readOnly={busy}
            onChange={event => update({ evaluator: { kind: mode, ...structured, key: event.target.value || undefined } })} />
        </label>
        <div className="grid grid-cols-2 gap-2">
          {(['absoluteTolerance', 'relativeTolerance'] as const).map(field =>
            <label key={field} className="grid min-w-0 gap-1">
              {field === 'absoluteTolerance' ? t('Absolute tolerance', '绝对容差') : t('Relative tolerance', '相对容差')}
              <input type="number" min="0" step="any" autoComplete="off" className="input min-w-0 text-xs"
                id={id + '-' + field} placeholder={field === 'absoluteTolerance' ? '0.1' : '0.01'}
                value={structured?.[field] ?? ''} readOnly={busy} onChange={event => update({
                  evaluator: { kind: mode, ...structured, [field]: event.target.value === '' ? undefined : event.target.valueAsNumber },
                })} />
            </label>)}
        </div>
        <p>{t('Use 0.01 for 1%. The larger allowance applies. Keys must match exactly.',
          '0.01 表示 1%。取两种允许误差的较大值，主键须完全匹配。')}</p>
      </div>
    </details>}
  </>;
}

function FileGroup({ id, busy, kind, rows, update, onReading }: Pick<FileProps, 'id' | 'busy' | 'onReading'> & {
  kind: 'inputs' | 'outputs'; rows: FileRow[]; update: (rows: FileRow[]) => void;
}) {
  const { t } = useI18n();
  const picker = useRef<HTMLInputElement>(null);
  const [error, setError] = useState('');
  const input = kind === 'inputs';
  const title = input ? t('Input files', '输入文件') : t('Deliverables', '交付文件');
  const prefix = id + '-' + kind;
  function edit(index: number, patch: Partial<FileRow>) {
    update(rows.map((row, i) => i === index ? { ...row, ...patch } : row));
  }
  async function read(files: File[]) {
    if (!files.length) return;
    onReading(true);
    setError('');
    try {
      const added = await Promise.all(files.map(readUpload));
      update([...rows, ...added]);
    } catch {
      setError(t('Could not read the selected files. Try uploading them separately.', '无法读取所选文件，请尝试分别上传。'));
    } finally {
      onReading(false);
    }
  }
  return <div className="grid min-w-0 content-start gap-2" data-files={kind}>
    <div className="flex flex-wrap items-center gap-1">
      <h4 className="me-auto text-sm font-medium">{title}</h4>
      <input type="file" id={prefix + '-upload'} hidden multiple ref={picker} disabled={busy}
        onChange={event => {
          const files = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = '';
          void read(files);
        }} />
      <button type="button" className="btn btn--sm" id={prefix + '-choose'} disabled={busy} onClick={() => picker.current?.click()}
        aria-label={t('Choose ', '选择') + title}>{input ? t('Upload', '上传') : t('Upload reference', '上传参考')}</button>
      {!input && <button type="button" className="btn btn--sm" id={prefix + '-declare'} disabled={busy}
        onClick={() => { setError(''); update([...rows, { name: '', content: '', noReference: true }]); }}>
        {t('Path only', '仅填路径')}
      </button>}
      <button type="button" className="btn btn--ghost btn--sm text-accent-ink" id={prefix + '-add'} disabled={busy}
        aria-label={t('Enter ', '手填') + title} onClick={() => { setError(''); update([...rows, { name: '', content: '' }]); }}>
        {input ? t('Enter', '手填') : t('Enter reference', '手填参考')}
      </button>
    </div>
    {rows.map(({ name, content, encoding, noReference }, i) => <div key={i} className="grid min-w-0 gap-2 border-t border-line pt-2">
      <div className="flex min-w-0 items-center gap-1">
        <input type="text" id={prefix + '-name-' + i} className="input min-w-0 flex-1 font-mono text-sm" required
          placeholder={input ? 'input.csv' : 'result.csv'} spellCheck={false} autoComplete="off"
          value={name} readOnly={busy} aria-label={title + ' ' + (i + 1) + t(' path', ' 路径')}
          onChange={event => edit(i, { name: event.currentTarget.value })} />
        <button type="button" className="btn btn--sm btn--ghost text-muted" disabled={busy}
          aria-label={t('Remove ', '移除') + (name || title + ' ' + (i + 1))}
          onClick={() => update(rows.filter((_, index) => index !== i))}>×</button>
      </div>
      {noReference ? <label className="flex items-start gap-2 text-xs text-muted">
        <input type="checkbox" id={prefix + '-presence-' + i} disabled={busy} checked={!!rows[i].presenceOnly}
          onChange={event => edit(i, { presenceOnly: event.currentTarget.checked })} />
        {t('No separate content check. This file must be present and may be part of a joint check.',
          '无需单独检查内容。文件仍须交付，可参与联合核对。')}
      </label> : encoding ? <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted">
        <span>{t('Binary', '二进制')}  {byteCount(content).toLocaleString()} {t('bytes', '字节')}</span>
        <button type="button" className="text-accent-ink hover:underline" disabled={busy}
          onClick={() => downloadFile(name, content, true)}>{t('Download', '下载')}</button>
      </div> : <textarea className="textarea min-w-0 font-mono text-xs/5" id={prefix + '-content-' + i} rows={3}
        spellCheck={false} value={content} readOnly={busy} aria-label={title + ' ' + (i + 1) + t(' contents', ' 内容')}
        placeholder={input ? t('File content', '输入文件的内容') : t('Expected file content', '期望生成的文件内容')}
        onChange={event => edit(i, { content: event.currentTarget.value })} />}
      <RuleFields row={rows[i]} id={prefix + '-' + i} input={input || !!noReference} title={title + ' ' + (i + 1)}
        busy={busy} update={patch => edit(i, patch)} setError={setError} />
    </div>)}
    <FieldError>{error}</FieldError>
  </div>;
}

export function FileFields({ id, busy, files, onChange, onReading }: FileProps) {
  const { t } = useI18n();
  const [editing, setEditing] = useState(false);
  if (!files || ((files.environment || files.service) && !files.inputs.length && !files.outputs.length && !editing)) {
    return <button type="button" className="btn btn--sm btn--ghost w-fit text-accent-ink" id={id + '-files'}
      disabled={busy} onClick={() => {
        setEditing(true);
        if (!files) onChange({ inputs: [], outputs: [] });
      }}>
      <span aria-hidden="true">+</span>{t('File task', '文件任务')}
    </button>;
  }
  return <section className="grid w-full min-w-0 gap-2 rounded-xl border border-line bg-inset p-3">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="text-sm font-semibold">{t('File task', '文件任务')}</h3>
      <button type="button" className="btn btn--ghost btn--sm text-muted" disabled={busy} onClick={() => {
        setEditing(false);
        onChange(updateTask(files, { inputs: [], outputs: [], explicitPaths: undefined, outputMode: undefined,
          reply: files.reply === 'forbidden' ? undefined : files.reply }));
      }}>
        {t('Remove files', '移除文件任务')}
      </button>
    </div>
    <p className="field__hint">{t('Reference files are compared automatically, including empty files. A criterion for the same path can replace the default comparison. Explicit comparison rules still apply.',
      '参考文件会自动比对，空文件也算参考。同路径判项可替代默认比较，明确指定的比较规则仍生效。')}</p>
    <div className="customization-file-columns">
      {(['inputs', 'outputs'] as const).map(kind => <FileGroup key={kind} id={id} busy={busy} kind={kind}
        rows={files[kind]} onReading={onReading} update={rows => onChange({ ...files, [kind]: rows })} />)}
    </div>
  </section>;
}

export function ReplyField({ id, busy, files, onChange, withText }: Omit<FileProps, 'onReading'> & { withText: boolean }) {
  const { t } = useI18n();
  if (!files) return null;
  const options = [
    { value: 'auto', label: t('Automatic', '自动') },
    { value: 'daily', label: t('No extra delivery hints', '不附加交付要求') },
    { value: 'instructed', label: t('Include output paths and reply rules', '附上交付路径和正文要求') },
  ];
  return <>
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <label htmlFor={id + '-reply'}>{t('Written reply', '回答正文')}</label>
      <Select id={id + '-reply'} value={files.reply ?? 'auto'} disabled={busy}
        className="input min-w-0 flex-1" options={[
          { value: 'auto', label: (files.outputs.length || files.outputMode === 'open') && !withText ? t('Optional by default', '正文默认可选') : t('Required by default', '正文默认必交') },
          { value: 'required', label: t('Required', '必须提交') },
          { value: 'optional', label: t('Optional', '可选') },
          { value: 'forbidden', label: t('Files only', '仅交文件，禁止正文'), disabled: !files.outputs.length && files.outputMode !== 'open' },
        ]} onValueChange={value => onChange({ ...files, reply: value === 'auto' ? undefined : value as FileTask['reply'] })} />
    </div>
    <details className="customization-goal-details text-sm">
      <summary className="text-accent-ink">
        {t('Advanced task settings', '任务进阶设置')}
        {files.actorView && <span className="ms-2 text-xs text-muted">{options.find(o => o.value === files.actorView)?.label}</span>}
      </summary>
      <div className="mt-2 flex min-w-0 flex-wrap items-center gap-2">
        <label htmlFor={id + '-output-mode'}>{t('Files to collect', '文件收取范围')}</label>
        <Select id={id + '-output-mode'} value={files.outputMode ?? 'auto'} disabled={busy}
          className="input min-w-0 flex-1" options={[
            { value: 'auto', label: t('Automatic', '自动') },
            { value: 'open', label: t('Allow any output name', '允许自由命名') },
            { value: 'fixed', label: t('Only listed paths', '仅按指定路径收取') },
          ]} onValueChange={value => onChange({ ...files, outputMode: value === 'auto' ? undefined : value as FileTask['outputMode'] })} />
      </div>
      <div className="mt-2 flex min-w-0 flex-wrap items-center gap-2">
        <label htmlFor={id + '-actor-view'}>{t('Delivery hints', '交付提示')}</label>
        <Select id={id + '-actor-view'} value={files.actorView ?? 'auto'} disabled={busy}
          className="input min-w-0 flex-1" options={options}
          onValueChange={value => onChange({ ...files, actorView: value === 'auto' ? undefined : value as FileTask['actorView'] })} />
      </div>
      <p className="field__hint mt-1">{t(
        'Everyday requests allow any output name and omit delivery hints by default. Reference contents stay private.',
        '日常请求默认允许自由命名，不附加交付要求。参考内容始终对答题底座保密。',
      )}</p>
    </details>
  </>;
}

export function FileContents({ files, label, actual = false, encodings, evaluators }: {
  files?: Record<string, string>; label: string; actual?: boolean;
  encodings?: FileTask['encodings']; evaluators?: FileTask['evaluators'];
}) {
  const { t } = useI18n();
  if (!files || !Object.keys(files).length) return null;
  return <section className="mt-2 grid min-w-0 content-start gap-1.5" data-files={actual ? 'artifacts' : 'task'}>
    <h4 className="text-xs font-medium text-muted">{label}</h4>
    {Object.entries(files).map(([path, text], i) => <div key={path} className="customization-file-view">
      <details open={actual && i === 0}>
        <summary className="cursor-pointer font-mono text-sm text-accent-ink">{path}</summary>
        {evaluators && Object.hasOwn(evaluators, path) && <p className="mt-1 text-xs text-muted"><RuleSummary rule={evaluators[path]} /></p>}
        {encodings?.[path] === 'base64'
          ? <p className="mt-1 text-xs text-muted">{t('Binary', '二进制')}  {byteCount(text).toLocaleString()} {t('bytes', '字节')}</p>
          : <pre className="mt-1 max-h-44 overflow-auto font-mono text-xs/5 whitespace-pre-wrap">{text || t('(Empty file)', '（空文件）')}</pre>}
      </details>
      <button type="button" className="text-xs text-accent-ink hover:underline" aria-label={t('Download ', '下载 ') + path}
        data-download={path} onClick={() => downloadFile(path, text, encodings?.[path] === 'base64')}>{t('Download', '下载')}</button>
    </div>)}
  </section>;
}
