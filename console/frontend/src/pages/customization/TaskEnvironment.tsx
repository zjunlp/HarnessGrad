import { useState } from 'react';
import type { TaskCapabilities, TaskEnvironmentInfo, TaskReport } from '../../../../../customization/contract';
import type { TrialEvidence } from '../../../../../customization/src/project-contract';
import { orderedOperations } from '../../../../../customization/src/operation-order';
import Select from '../../components/primitives/Select';
import { useI18n } from '../../core/preferences';
import { downloadFile } from './fileTransport';
import { verdictLabel } from './EvaluationDetails';

function Capabilities({ capabilities }: { capabilities: TaskCapabilities }) {
  const { t } = useI18n();
  const { operations, tools, recovery, limits } = capabilities;
  return <details className="customization-goal-details">
    <summary className="text-accent-ink">{t('Available operations and limits', '可用操作与限制')}</summary>
    <dl className="mt-1.5 grid gap-1.5">
      {operations.length > 0 && <div>
        <dt className="text-muted">{t('Operations', '可用操作')}</dt>
        {operations.map(name => <dd key={name}><code>{name}</code> {tools?.[name]}</dd>)}
      </div>}
      {limits.length > 0 && <div>
        <dt className="text-muted">{t('Limits', '使用限制')}</dt>
        {limits.map((limit, i) => <dd key={i}>{limit}</dd>)}
      </div>}
      {recovery.length > 0 && <div>
        <dt className="text-muted">{t('Recovery options', '恢复方式')}</dt>
        {recovery.map((item, i) => <dd key={i}>{item}</dd>)}
      </div>}
    </dl>
  </details>;
}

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
      <ul className="grid min-w-0 gap-1.5">
        {selected.components.map(item => <li key={item.id} className="grid min-w-0 gap-1 rounded border border-line bg-panel px-2 py-1">
          <p><code>{item.id}</code> <span className="text-muted">{item.type}</span></p>
          {item.capabilities && <Capabilities capabilities={item.capabilities} />}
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

type Report = TaskReport | NonNullable<TrialEvidence['taskEnvironment']>;
type Component = Report['components'][number];
type Call = Component['calls'][number];

function OperationReason({ reason }: { reason: string }) {
  const { t } = useI18n();
  const labels: Record<string, string> = {
    invalid_input: t('Invalid input', '参数无效'),
    tool_error: t('Tool error', '工具报错'),
    policy_denied: t('Denied by policy', '权限策略拦截'),
    control_unavailable: t('Control unavailable', '控件不可用'),
    session_restored: t('Session restored', '会话已恢复'),
    http_rejected: t('Request rejected', '请求被拒绝'),
    http_error: t('HTTP error', '请求出错'),
    response_lost: t('Response lost', '未收到响应'),
    write_unverified: t('Write unverified', '写入结果尚未核实'),
    no_receipt: t('No receipt', '未取得回执'),
    receipt_confirmed: t('Confirmed by receipt', '回执确认已生效'),
    receipt_rejected: t('Rejected by receipt', '回执确认被拒绝'),
    receipt_pending: t('Receipt pending', '回执待确认'),
    command_failed: t('Command failed', '命令执行失败'),
    command_timeout: t('Command timed out', '命令执行超时'),
    command_output_limit: t('Command output limit exceeded', '命令输出超限'),
    command_signalled: t('Command interrupted by a signal', '命令被信号中断'),
  };
  return <p className="mt-0.5">
    {Object.hasOwn(labels, reason) ? labels[reason] : t('Reason', '原因')} <code className="text-muted">{reason}</code>
  </p>;
}

// A tool can return normally while the service rejects the write. Only
// the recorded effect says whether the requested change was confirmed.
function Operation({ call }: { call: Call }) {
  const { t } = useI18n();
  const { tool, ok, durationMs, facts } = call;
  const effect = facts?.effect;
  const status = <span className="inline-flex max-w-full flex-wrap items-baseline gap-x-2 gap-y-1">
    <code>{tool}</code>
    {facts?.path && <code>{facts.path}</code>}
    {facts?.httpStatus != null && <span className={facts.httpStatus >= 400 ? 'text-bad' : undefined}>
      HTTP {facts.httpStatus}
    </span>}
    <span className={ok ? 'text-muted' : 'text-bad'}>{facts
      ? ok ? t('Tool returned', '工具已返回') : t('Tool failed', '工具调用失败')
      : ok ? t('Succeeded', '执行成功') : t('Failed', '执行失败')}</span>
    {effect && <strong data-effect={effect} className={effect === 'confirmed' ? 'text-ok' : effect === 'none'
      ? 'text-muted' : effect === 'unknown' ? 'text-warn' : 'text-bad'}>
      {{ confirmed: t('Effect confirmed', '操作已生效'), rejected: t('Rejected', '操作被拒绝'),
        unknown: t('Effect unknown', '操作是否生效未知'), none: t('No effect', '未产生变更'),
        blocked: t('Blocked', '操作被拦截') }[effect]}
    </strong>}
    {durationMs != null && <span className="text-muted tabular-nums">{durationMs} ms</span>}
  </span>;
  return <li className="min-w-0">
    {'digest' in call && call.digest ? <details>
      <summary className="cursor-pointer">{status}</summary>
      <code className="break-all text-muted">{call.digest}</code>
    </details> : status}
    {facts?.target !== undefined && <span>{t('Target control', '操作控件')} #{facts.target}</span>}
    {facts?.outputBytes !== undefined && <p>{t('Output', '返回内容')} {facts.outputBytes} B</p>}
    {facts?.controls && <details>
      <summary>{t('Controls returned', '返回的控件')} {facts.controls.length}</summary>
      {facts.controls.map(item => <p key={item.id}>#{item.id} {item.enabled ? t('Enabled', '可用') : t('Disabled', '禁用')}
        {item.writable && t(' / Editable', ' / 可输入')}
        {item.checked !== undefined && (item.checked ? t(' / Checked', ' / 已选') : t(' / Unchecked', ' / 未选'))}</p>)}
    </details>}
    {facts?.reason && <OperationReason reason={facts.reason} />}
    {!!facts?.recovery?.length && <p className="mt-0.5 text-ink">
      {t('Recovery options', '恢复方式')} <code>{facts.recovery.join(t(', ', '、'))}</code>
    </p>}
  </li>;
}

export function Operations({ calls, ordered }: { calls: Call[]; ordered: boolean }) {
  return <ol className={'mt-1 grid max-h-56 gap-1.5 overflow-auto ' + (ordered ? 'list-decimal ps-6' : '')}>
    {calls.map((call, index) => <Operation key={index} call={call} />)}
  </ol>;
}

function ComponentResult({ item, showCalls }: { item: Component; showCalls: boolean }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const { id, type, status, reason } = item;
  const checks = 'checks' in item ? item.checks : undefined;
  const details = 'details' in item ? item.details : undefined;
  const measurements = 'measurements' in item ? item.measurements : undefined;
  const changes = details?.changes;
  const repository = type === 'repository' && Array.isArray(changes) && changes.every(isChange);
  const fields = Object.entries({ ...details, ...measurements }).filter(([key]) => key !== 'changes');
  return <li className="grid min-w-0 gap-1.5 border-t border-line pt-2">
    <h5 className="flex flex-wrap items-baseline gap-x-2">
      <code>{id}</code> <span className="text-muted">{type}</span>
      <strong className={status === 'pass' ? 'text-ok' : status === 'fail' ? 'text-bad' : 'text-warn'}>
        {verdictLabel(status, t)}
      </strong>
    </h5>
    <p className="whitespace-pre-wrap">{reason}</p>
    {checks && <p className="text-muted">
      {t('Checks run', '已执行检查')} {checks.executed}/{checks.total} · {t('Failed', '未通过')} {checks.failed}
    </p>}
    {showCalls && !!item.calls.length && <Operations calls={item.calls} ordered={false} />}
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

export function TaskEnvironmentReport({ report }: { report: Report }) {
  const { t } = useI18n();
  const { operations, order } = orderedOperations(report.components.flatMap(item =>
    item.calls.map(call => ({ ...call, tool: item.id + '.' + call.tool }))));
  return <section className="mt-3 grid min-w-0 gap-2 rounded-lg bg-inset p-2 text-xs [overflow-wrap:anywhere]">
    <h4 className="font-medium">{t('Environment report', '环境实测报告')} <code>{report.id}</code></h4>
    {operations.length > 0 && (order === 'complete' ? <details className="customization-goal-details" open>
      <summary className="text-accent-ink">{t('Operation order', '操作顺序')} ({operations.length})</summary>
      <Operations calls={operations} ordered />
    </details> : <p className="text-muted">{t('Order unavailable. Calls grouped by component.',
      '无法核实操作顺序，按组件列出调用。')}</p>)}
    <ul className="grid min-w-0 gap-2">
      {report.components.map(item => <ComponentResult key={item.id} item={item} showCalls={order !== 'complete'} />)}
    </ul>
    {'digest' in report && <details className="customization-goal-details text-muted">
      <summary>{t('Environment fingerprint', '环境指纹')}</summary>
      <code className="break-all">{report.digest}</code>
    </details>}
  </section>;
}
