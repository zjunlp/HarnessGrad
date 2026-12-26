import { useMemo, useState } from 'react';
import { useI18n } from '../../core/preferences';
import type { Answer, FileTask } from '../../../../../customization/contract';
import { byteCount, comparisonMode } from './fileTransport';
import { diffRows, previewImage } from './caseDiff';

type Source = { label: string; answer: Answer };
type Column = { label: string; value?: string };
type Translate = ReturnType<typeof useI18n>['t'];

function fileValue(answer: Answer, path: string) {
  return answer.artifacts && Object.hasOwn(answer.artifacts, path) ? answer.artifacts[path] : undefined;
}

function fileSummary(task: FileTask, { answer, label }: Source, t: Translate) {
  let missing = 0, changed = 0, unverified = 0;
  for (const name of task.deliverables ?? Object.keys(task.outputs)) {
    const value = fileValue(answer, name);
    if (value === undefined) missing++;
    else if (!Object.hasOwn(task.outputs, name)) unverified++;
    else if (value !== task.outputs[name]) changed++;
  }
  const extra = answer.extraArtifactCount ?? 0;
  const issues = [
    missing && t(`${missing} missing`, `缺少 ${missing} 个`),
    extra && t(`${extra} extra`, `多交 ${extra} 个`),
    changed && t(`${changed} with different content`, `${changed} 个内容有差异`),
    unverified && t(`${unverified} without a reference file`, `${unverified} 个无参考成品`),
  ].filter(Boolean);
  return label + ' · ' + (issues.join(t(', ', '，')) || t('Same file contents', '文件内容相同'));
}

function BinaryFiles({ columns, path }: { columns: Column[]; path: string }) {
  const { t, language } = useI18n();
  return <div className="case-diff-images">
    {columns.map(({ label, value }, index) => {
      const src = value && previewImage(path, value);
      return <figure key={index}>
        <figcaption className="text-xs">
          <strong>{label}</strong>
          <span className="text-muted">{value === undefined ? t('Missing file', '缺少文件') :
            t('Binary', '二进制') + ' · ' + byteCount(value).toLocaleString(language) + t(' bytes', ' 字节')}</span>
          {index > 0 && value !== undefined && columns[0].value !== undefined && <span>
            {columns[0].value === value ? t('Same bytes', '字节相同') : t('Different bytes', '字节不同')}
          </span>}
        </figcaption>
        {src && <img alt={label + ' · ' + path} loading="lazy" decoding="async" src={src}
          onError={event => { event.currentTarget.hidden = true; }} />}
      </figure>;
    })}
  </div>;
}

function Line({ value, number, truncated }: { value: string; number: number; truncated?: boolean }) {
  const end = value.match(/(\r\n?|\n)$/)?.[0];
  const body = (end ? value.slice(0, -end.length) : value).replace(/\uFEFF/g, '⟨BOM⟩').replace(/\t/g, '⇥');
  let last = body.length;
  while (body[last - 1] === ' ') last--;
  return <>
    <span className="case-diff-line">{number}</span>
    {body.slice(0, last)}{'·'.repeat(body.length - last)}
    <span className="case-diff-end">{truncated ? '…' : !end ? 'EOF' : end === '\n' ? 'LF' : end === '\r' ? 'CR' : 'CRLF'}</span>
  </>;
}

function ValueTable({ columns, format, fieldKey }: { columns: Column[]; format?: 'csv' | 'json'; fieldKey?: string }) {
  const { t } = useI18n();
  const [raw, setRaw] = useState(false);
  const [all, setAll] = useState(false);
  const [limit, setLimit] = useState(80);
  const result = useMemo(() => diffRows(columns.map(c => c.value), raw ? undefined : format, fieldKey),
    [columns, raw, format, fieldKey]);
  const differences = result.rows.filter(({ cells }) => cells.some(cell => cell?.value !== cells[0]?.value));
  const visible = all ? result.rows : differences;
  return <>
    <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-xs">
      <strong>{result.fields ? t('Fields with differences', '差异字段') : t('Lines with differences', '差异行')} {differences.length}</strong>
      {format && <label><input type="checkbox" checked={raw} onChange={() => setRaw(!raw)} /> {t('Compare as text', '按原文逐行对比')}</label>}
      {differences.length < result.rows.length && <label><input type="checkbox" checked={all}
        onChange={() => setAll(!all)} /> {t('Include unchanged values', '显示相同内容')}</label>}
    </div>
    {format && !raw && !result.fields && <p className="text-xs text-muted">
      {t('Could not align these fields. Showing the original lines.', '字段无法可靠对齐，已切换为原文逐行对比。')}
    </p>}
    {result.clipped && <p className="text-xs text-warn">
      {t('Preview only. Each column is limited to 1,000 lines or 128 Ki characters.',
        '仅统计预览范围内的差异，每列最多显示 1,000 行或 131,072 个字符。')}
    </p>}
    <div className="case-diff-scroll">
      <table className="case-diff-table" aria-label={t('Recorded output differences', '实际输出差异')}>
        <thead><tr>
          {result.fields && <th scope="col">{t('Field', '字段')}</th>}
          {columns.map(({ label, value }, i) => <th scope="col" key={i}>{label}
            {value === undefined && <span className="ms-2 text-warn">{t('Missing file', '缺少文件')}</span>}
          </th>)}
        </tr></thead>
        <tbody>{visible.slice(0, limit).map(({ cells, field }, i) => <tr key={i}>
          {result.fields && <th scope="row"><code>{field}</code></th>}
          {cells.map((cell, index) => <td key={index} data-different={cell?.value !== cells[0]?.value || undefined}>
            {cell ? <code>{cell.line ? <Line number={cell.line} value={cell.value} truncated={cell.truncated} /> : cell.value}</code>
              : <span className="text-muted">{result.fields && columns[index].value !== undefined ? t('Absent', '缺失') : '—'}</span>}
          </td>)}
        </tr>)}</tbody>
      </table>
      {visible.length > limit && <button className="btn btn--ghost btn--sm text-accent-ink" type="button"
        onClick={() => setLimit(limit + 80)}>{t('Show more', '显示更多')} {limit} / {visible.length}</button>}
    </div>
  </>;
}

type ComparisonProps = { sources: Source[]; files?: FileTask; expected?: string };

export function DifferenceView({ sources, files, expected }: ComparisonProps) {
  const { t } = useI18n();
  const [selected, setSelected] = useState<string>();
  const paths = files?.deliverables ?? Object.keys(files?.outputs ?? {});
  const compareReplies = expected !== undefined || sources.length > 1 && sources.some(s => s.answer.output);
  const differs = (name: string) => {
    const reference = files && Object.hasOwn(files.outputs, name) ? files.outputs[name] : fileValue(sources[0].answer, name);
    return sources.some(({ answer }) => fileValue(answer, name) !== reference);
  };
  const path = selected === '' && compareReplies ? '' :
    selected && paths.includes(selected) ? selected : paths.find(differs) ?? paths[0];
  const reference = path && files ? Object.hasOwn(files.outputs, path) ? files.outputs[path] : undefined : expected;
  const columns: Column[] = sources.map(({ label, answer }) => ({
    label, value: path ? fileValue(answer, path) : answer.output,
  }));
  if (reference !== undefined) columns.unshift({ label: t('Expected', '预期'), value: reference });
  const evaluator = files?.evaluators?.[path];
  const binary = files?.encodings?.[path] === 'base64' || sources.some(s => s.answer.artifactEncodings?.[path] === 'base64');
  // Expected answer text is supplied only for exact matches. JSON field
  // alignment would hide literal differences in whitespace and key order.
  const kind = path ? comparisonMode({ name: path, content: '', evaluator, encoding: binary ? 'base64' : undefined })
    : expected === undefined && columns.every(c => /^\s*[\[{]/.test(c.value ?? '')) ? 'json' : 'text';
  const fieldKey = evaluator?.kind === 'csv' || evaluator?.kind === 'json' ? evaluator.key : undefined;
  return <div className="grid min-w-0 gap-2">
    {paths.length > 0 && <div className="case-diff-paths" role="group" aria-label={t('Select an output', '选择输出')}>
      {paths.map(name => <button type="button" key={name} aria-pressed={path === name} onClick={() => setSelected(name)}>
        <code>{name}</code>{differs(name) && <span>{t('Different', '有差异')}</span>}
        {files && !Object.hasOwn(files.outputs, name) && <span>{t('No reference file', '无参考成品')}</span>}
      </button>)}
      {compareReplies && <button type="button" aria-pressed={path === ''} onClick={() => setSelected('')}>
        {t('Answer text', '答复文字')}
      </button>}
    </div>}
    {path && reference === undefined && columns.length === 1
      ? <p className="text-xs text-muted">{columns[0].value === undefined ? t('Missing file', '缺少文件')
        : t('No reference file for comparison.', '没有可供比对的参考成品。')}</p>
      : kind === 'bytes' ? <BinaryFiles key={path} path={path} columns={columns} /> :
      <ValueTable key={path} columns={columns} format={kind === 'text' ? undefined : kind} fieldKey={fieldKey} />}
    <p className="text-xs text-muted">{t('Differences show recorded values. The service verdict accounts for criteria and tolerances.',
      '这里对比记录的原始值。判定标准和数值容差以服务端评分为准。')}</p>
  </div>;
}

export function CaseDifferences({ sources, files, expected }: ComparisonProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const withFiles = files && (files.deliverables ?? Object.keys(files.outputs)).length > 0;
  if (!sources.length || (!withFiles && expected === undefined && sources.length === 1)) return null;
  const baseline = expected ?? sources[0].answer.output;
  return <details className="case-diff" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>
      <strong>{withFiles ? t('Compare files', '核对交付文件') : t('Compare answers', '核对回答差异')}</strong>
      {withFiles ? sources.map((source, i) => <span key={i}>{fileSummary(files, source, t)}</span>)
        : <span>{sources.every(({ answer }) => answer.output === baseline)
          ? t('Identical text', '文本相同') : t('Text differs', '文本有差异')}</span>}
    </summary>
    {open && <DifferenceView sources={sources} files={files} expected={expected} />}
  </details>;
}
