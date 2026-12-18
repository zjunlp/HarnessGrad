import { useState } from 'react';
import type { TaskComponentReport, TaskEnvironmentInfo, TaskReport } from '../../../../../customization/contract';
import Select from '../../components/primitives/Select';
import { useI18n } from '../../core/preferences';
import { downloadFile } from './CustomizationFiles';
import { verdictLabel } from './EvaluationDetails';

export function TaskEnvironmentField({ id, busy, environments, value, onChange }: {
  id: string; busy: boolean; environments?: TaskEnvironmentInfo[]; value?: string;
  onChange: (environment?: string) => void;
}) {
  const { t } = useI18n();
  if (!environments?.length && !value) return null;
  const selected = environments?.find(item => item.id === value);
  const missing = !!value && !!environments && !selected;
  return <div className="grid min-w-0 gap-1.5">
    <div className="flex min-w-0 flex-wrap items-center gap-2 text-sm">
      <label htmlFor={id}>{t('Task environment', '任务环境')}</label>
      <Select id={id} className="input min-w-0 flex-[1_1_14rem]" detailsInMenu disabled={busy || !environments}
        aria-invalid={missing} value={value ?? ''} onValueChange={option => onChange(option || undefined)}
        options={[
          { value: '', label: t('None', '不使用') },
          ...(value && !selected ? [{ value, label: value, disabled: true }] : []),
          ...(environments ?? []).map(item => ({ value: item.id, label: item.title, detail: item.id })),
        ]} />
    </div>
    {missing && <p role="alert" className="text-xs text-warn">
      {t('This environment is no longer available.', '此环境已不可用。')}
    </p>}
    {selected && <div className="grid min-w-0 gap-1.5 rounded-lg bg-inset p-2 text-xs [overflow-wrap:anywhere]">
      {selected.description && <p className="whitespace-pre-wrap">{selected.description}</p>}
      <p className="text-muted">{t('All components below are included in this task. You can also add files and a local service.',
        '本题使用以下全部组件。还可以添加文件和本地服务。')}</p>
      <ul className="flex min-w-0 flex-wrap gap-1.5">
        {selected.components.map(item => <li key={item.id} className="rounded border border-line bg-panel px-2 py-1">
          <code>{item.id}</code> <span className="text-muted">{item.type}</span>
        </li>)}
      </ul>
    </div>}
  </div>;
}

type Change = { path: string; kind: 'delete' }
  | { path: string; kind: 'add' | 'modify'; mode: string; sha256: string; base64: string };

function isChange(item: unknown): item is Change {
  if (!item || typeof item !== 'object') return false;
  const row = item as Record<string, unknown>;
  return typeof row.path === 'string' && (row.kind === 'delete' || (row.kind === 'add' || row.kind === 'modify')
    && typeof row.mode === 'string' && typeof row.sha256 === 'string' && typeof row.base64 === 'string');
}

function RepositoryChanges({ changes }: { changes: Change[] }) {
  const { t } = useI18n();
  const [error, setError] = useState(false);
  const labels = { add: t('Added', '新增'), modify: t('Modified', '修改'), delete: t('Deleted', '删除') };
  function download(change?: Change) {
    setError(false);
    try {
      if (!change) downloadFile('changes.json', JSON.stringify(changes, null, 2), false);
      else if (change.kind !== 'delete') downloadFile(change.path, change.base64, true);
    } catch { setError(true); }
  }
  return <section className="grid min-w-0 gap-1">
    <h5 className="flex flex-wrap items-baseline gap-2">
      {t('Repository changes', '仓库变更')} {changes.length}
      {!!changes.length && <button type="button" className="ms-auto text-accent-ink hover:underline"
        onClick={() => download()}>{t('Download changes', '下载变更集')}</button>}
    </h5>
    <ul className="grid max-h-52 gap-1 overflow-auto">
      {changes.map((change, index) => <li key={index} className="flex min-w-0 items-baseline gap-2">
        <span className="shrink-0 text-muted">{labels[change.kind]}</span>
        {change.kind === 'delete' ? <code className="break-all">{change.path}</code> : <>
          <details className="min-w-0">
            <summary className="cursor-pointer break-all font-mono">{change.path}</summary>
            <code className="break-all text-muted">{change.mode} SHA-256 {change.sha256}</code>
          </details>
          <button type="button" className="ms-auto shrink-0 text-accent-ink hover:underline"
            aria-label={t('Download ', '下载 ') + change.path} onClick={() => download(change)}>
            {t('Download', '下载')}
          </button>
        </>}
      </li>)}
    </ul>
    {error && <p role="alert" className="text-warn">{t('Could not download the recorded file.', '无法下载记录中的文件。')}</p>}
  </section>;
}

function ComponentResult({ item }: { item: TaskComponentReport }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const { id, type, status, reason, calls, details } = item;
  const changes = details?.changes;
  const repository = type === 'repository' && Array.isArray(changes) && changes.every(isChange);
  const fields = details && Object.entries(details).filter(([key]) => !repository || key !== 'changes');
  return <li className="grid min-w-0 gap-1.5 border-t border-line pt-2">
    <h5 className="flex flex-wrap items-baseline gap-x-2">
      <code>{id}</code> <span className="text-muted">{type}</span>
      <strong className={status === 'pass' ? 'text-ok' : status === 'fail' ? 'text-bad' : 'text-warn'}>
        {verdictLabel(status, t)}
      </strong>
    </h5>
    <p className="whitespace-pre-wrap">{reason}</p>
    {calls.length ? <ol className="grid max-h-48 list-decimal gap-1 overflow-auto ps-6">
      {calls.map(({ tool, ok, digest, durationMs }, index) => <li key={index}>
        <details>
          <summary className="cursor-pointer">
            <code>{tool}</code>{' '}
            {durationMs !== undefined && <span className="text-muted tabular-nums">{durationMs} ms </span>}
            <span className={ok ? 'text-muted' : 'text-bad'}>{ok ? t('Succeeded', '执行成功') : t('Failed', '执行失败')}</span>
          </summary>
          <code className="break-all text-muted">{digest}</code>
        </details>
      </li>)}
    </ol> : null}
    {repository && <RepositoryChanges changes={changes} />}
    {!!fields?.length && <details className="customization-goal-details" onToggle={event => setOpen(event.currentTarget.open)}>
      <summary className="text-accent-ink">{t('Component details', '组件详情')}</summary>
      {open && <dl className="grid max-h-52 gap-1.5 overflow-auto pt-1">
        {fields.map(([key, value]) => <div key={key}>
          <dt className="text-muted">{key}</dt>
          <dd className="whitespace-pre-wrap">{typeof value === 'string' ? value : JSON.stringify(value, null, 2)}</dd>
        </div>)}
      </dl>}
    </details>}
  </li>;
}

export function TaskEnvironmentReport({ report }: { report: TaskReport }) {
  const { t } = useI18n();
  const ordered = report.components.flatMap(item => item.calls.flatMap(call =>
    call.sequence === undefined ? [] : [{ ...call, id: item.id, sequence: call.sequence }]))
    .sort((a, b) => a.sequence - b.sequence);
  return <section className="mt-3 grid min-w-0 gap-2 rounded-lg bg-inset p-2 text-xs [overflow-wrap:anywhere]">
    <h4 className="font-medium">{t('Environment report', '环境实测报告')} <code>{report.id}</code></h4>
    {ordered.length > 0 && <details className="customization-goal-details">
      <summary className="text-accent-ink">{t('Operation order', '操作顺序')} ({ordered.length})</summary>
      <ol className="mt-2 grid max-h-52 list-decimal gap-1 overflow-auto ps-6">
        {ordered.map(call => <li key={call.sequence} value={call.sequence}>
          <code>{call.id}.{call.tool}</code>{' '}
          <span className={call.ok ? 'text-muted' : 'text-bad'}>
            {call.ok ? t('Succeeded', '执行成功') : t('Failed', '执行失败')}
          </span>
        </li>)}
      </ol>
    </details>}
    <ul className="grid min-w-0 gap-2">
      {report.components.map(item => <ComponentResult key={item.id} item={item} />)}
    </ul>
    <details className="customization-goal-details text-muted">
      <summary>{t('Environment fingerprint', '环境指纹')}</summary>
      <code className="break-all">{report.digest}</code>
    </details>
  </section>;
}
