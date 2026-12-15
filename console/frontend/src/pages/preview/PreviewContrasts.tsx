import Select from '../../components/primitives/Select';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { Run, Status } from '../../../../../customization/contract';
import type { ContrastReport } from '../../../../../customization/src/contrast-contract';
import { ApiError, postJson } from '../../core/http';
import { navigate } from '../../core/navigation';
import { useI18n } from '../../core/preferences';
import { useResource } from '../../core/resources';
import { reviewComplete } from './caseLinks';
import { componentLabel, components } from './componentTypes';
import { contrastInput, contrastPlan, replacements } from './contrastInput';
import { beginSubmission, completeSubmission, type Submission } from './previewOperations';
import { problem, projectStatusPath, runHref, runsPath } from './service';

type Props = { run: Run; onCreated: (run: Run) => void };

function Observation({ names, ms }: { names: string[]; ms?: number }) {
  const { t, language } = useI18n();
  return <td className="p-2 align-top">
    {names.length ? <code>{names.join(t(', ', '、'))}</code>
      : <span className="text-muted">{ms == null ? t('No data', '无记录') : t('No usage observed', '未观察到使用')}</span>}
    {ms != null && <span className="mt-0.5 block text-xs text-muted tabular-nums">
      {ms.toLocaleString(language)} {t('ms', '毫秒')}
    </span>}
  </td>;
}

function Report({ run, candidate, report }: { run: Run; candidate: number; report: ContrastReport }) {
  const { t } = useI18n();
  const outcomes = {
    gain: t('Improved', '改善'), loss: t('Regressed', '退步'), bothPass: t('Both passed', '均通过'),
    bothFail: t('Both failed', '均未通过'), unresolved: t('Inconclusive', '未判定'),
  };
  const actions = { add: t('Added', '新增'), remove: t('Removed', '移除'), replace: t('Replaced', '替换'), edit: t('Edited', '修改') };
  const parts: Record<string, string> = {
    source: t('source', '来源'), instructions: t('instructions', '指令'), entry: t('entry', '入口'),
    files: t('files', '文件'), dependencies: t('dependencies', '依赖'), runtime: t('runtime', '运行环境'), order: t('order', '指令顺序'),
  };
  const rows = report.control ? run.attempts?.[candidate - 1]?.comparisons : run.comparisons;
  const checks = reviewComplete(run.stage) ? report.checks
    : report.checks.filter(row => rows?.[row.example - 1]?.kind !== 'validation');
  const before = report.control ? t('Revision ', '候选版 ') + report.control : t('Starting combination', '起始组合');
  const after = t('Revision ', '候选版 ') + candidate;
  return <section className="grid min-w-0 gap-2 border-t border-line pt-3" data-contrast={candidate}>
    <h4 className="font-medium">{before} → {after}</h4>
    {report.changes.length ? <ul className="grid gap-1 text-xs">
      {report.changes.map(change => <li key={change.name} className="flex flex-wrap items-baseline gap-x-2">
        <span>{actions[change.action]}</span>
        <code>{change.name}</code>
        <span className="text-muted">{change.parts.map(key => parts[key] ?? key).join(t(', ', '、'))}</span>
        {(change.before || change.after) && <span className="text-muted">
          {change.before}{change.before && change.after && ' → '}{change.after}
        </span>}
      </li>)}
    </ul> : <p className="text-muted">{t('No component changes recorded.', '未记录组件改动。')}</p>}
    {!!checks.length && <>
      <p className="text-xs text-muted">{t('Only changed components are listed. A load, read or call does not establish which change caused the result.',
        '仅列出变动组件的加载、读取或调用记录，无法据此单独归因。')}</p>
      <table className="w-full table-fixed text-start text-sm">
        <thead className="text-xs text-muted"><tr>
          <th className="w-[32%] p-2 text-start">{t('Case', '用例')}</th>
          <th className="w-[16%] p-2 text-start">{t('Outcome', '结果')}</th>
          <th className="p-2 text-start">{before}</th>
          <th className="p-2 text-start">{after}</th>
        </tr></thead>
        <tbody>{checks.map(row => <tr key={row.example} className="border-t border-line" data-outcome={row.outcome}>
          <th scope="row" className="p-2 text-start align-top font-normal">
            {row.example}. {rows?.[row.example - 1]?.check.label || t('Case', '用例')}
          </th>
          <td className={'p-2 align-top ' + (row.outcome === 'gain' ? 'text-ok' : row.outcome === 'loss' ? 'text-bad' : '')}>
            {outcomes[row.outcome]}
          </td>
          <Observation names={row.before} ms={row.beforeMs} />
          <Observation names={row.after} ms={row.afterMs} />
        </tr>)}</tbody>
      </table>
    </>}
  </section>;
}

function NewContrast({ run, onCreated }: Props) {
  const { t } = useI18n();
  const items = components(run);
  const status = useResource<Status>(projectStatusPath(run.id), { timeoutMs: 12000 });
  const rows = items.map(item => ({ item, options: replacements(item, status.data?.catalog ?? [], run.harness) }));
  const [edits, setEdits] = useState(new Map<string, string | null>());
  const [prune, setPrune] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  if (items.length < 2 && !rows[0]?.options.length) return null;
  const plan = contrastPlan(items, edits, prune, status.data?.catalog);
  const issue = plan.empty ? t('Keep at least one component.', '请保留至少一个组件。')
    : plan.conflict ? t(`Pruning would also remove ${plan.conflict}. Choose one action.`, `清理会移除待替换的 ${plan.conflict}，请保留一种操作。`)
    : plan.dependent ? t(`${plan.dependent} requires ${plan.dependency}.`, `${plan.dependent} 依赖 ${plan.dependency}，请一并移除或保留依赖。`)
    : status.data && !status.data.available ? status.data.problem || t('Service unavailable.', '定制服务不可用。')
    : status.data && status.data.actor !== run.actor ? t('Restore the original answering model.', '请先恢复原来的答题模型。') : '';
  const disabled = pending || !edits.size || !!issue || !status.data || !!status.error;
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled || request.current) return;
    const input = contrastInput(run, plan.variant);
    const controller = new AbortController();
    request.current = controller;
    setPending(true);
    setError('');
    let submission: Submission | undefined;
    try {
      submission = beginSubmission(input);
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]);
      const next = await postJson<Run>(runsPath, { ...input, operationId: submission.id }, { signal });
      if (controller.signal.aborted) return;
      if (!next?.id) throw new Error();
      onCreated(next);
      if (await navigate(runHref(next.id))) completeSubmission(submission.id);
    } catch (reason) {
      if (controller.signal.aborted) return;
      if (submission && reason instanceof ApiError && [400, 413, 422].includes(reason.status)) completeSubmission(submission.id);
      setError(problem(reason, submission ? t('Submission unconfirmed. Retry with the same selection.', '提交尚未确认，请保留当前选择重试。')
        : t('Could not save the retry ID.', '无法保存重试编号。')));
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setPending(false);
      window.dispatchEvent(new Event('preview-submission-change'));
    }
  }
  return <details id="preview-new-contrast" className="preview-goal-details min-w-0 text-sm">
    <summary className="text-accent-ink">{t('Compare component changes', '新建组件对照')}</summary>
    <form className="mt-3 grid min-w-0 gap-3 rounded-lg border border-line p-3 [overflow-wrap:anywhere]" onSubmit={submit}>
      <p className="text-xs text-muted">{t('Rerun the same cases on the same harness and model. Changes apply only to the new run.',
        '用相同底座、模型和用例重新对照，改动仅用于新运行。')}</p>
      {rows.map(({ item, options }) => <div key={item.name} data-contrast-component={item.name} className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="min-w-0 flex-[1_1_14rem]">
          <span className="font-medium">{item.name}</span>
          <span className="ms-2 text-xs text-muted">{componentLabel(item.kind, t)}</span>
          {item.origin && <code className="block text-xs text-muted">{item.origin.id}</code>}
        </span>
        <Select aria-label={item.name} className="btn min-w-0 flex-[1_1_20rem]" disabled={pending}
          value={!edits.has(item.name) ? '' : edits.get(item.name) === null ? 'remove' : 'replace:' + edits.get(item.name)}
          onValueChange={value => {
            const next = new Map(edits);
            if (!value) next.delete(item.name);
            else next.set(item.name, value === 'remove' ? null : value.slice('replace:'.length));
            setEdits(next);
            setPrune(false);
            setError('');
          }}
          options={[
            { value: '', label: t('Keep', '保留原组件') },
            ...(items.length > 1 ? [{ value: 'remove', label: t('Remove', '移除') }] : []),
            ...options.map(option => ({ value: 'replace:' + option.id, label: t('Replace with ', '替换为 ') + option.id })),
          ]} />
      </div>)}
      {!!plan.orphans.length && <label className="flex items-start gap-2">
        <input className="mt-1" type="checkbox" checked={prune} disabled={pending}
          onChange={event => { setPrune(event.currentTarget.checked); setError(''); }} />
        {t('Remove newly unused tools and services', '同时移除不再被引用的工具和服务')} {plan.orphans.join(t(', ', '、'))}
      </label>}
      {status.error && <button type="button" className="btn btn--sm justify-self-start" onClick={status.refresh}>
        {t('Reload component catalog', '重新加载组件目录')}</button>}
      {(error || issue) && <p className="text-bad" role="alert">{error || issue}</p>}
      <button className="btn btn--primary justify-self-start" type="submit" disabled={disabled}>
        {pending ? t('Submitting…', '正在提交…') : t('Start comparison', '开始对照')}
      </button>
    </form>
  </details>;
}

export function PreviewContrasts({ run, onCreated }: Props) {
  const { t } = useI18n();
  return <>
    {!!run.contrasts?.length && <details id="preview-contrasts" className="preview-goal-details min-w-0 text-sm [overflow-wrap:anywhere]">
      <summary className="text-accent-ink">{t('Component comparisons', '组件对照结果')} {run.contrasts.length}</summary>
      <div className="mt-3 grid min-w-0 gap-3">
        {run.contrasts.map(({ candidate, report }, index) => <Report key={index} run={run} candidate={candidate} report={report} />)}
      </div>
    </details>}
    {run.stage === 'ready' && !!run.trial?.trim() && !!run.comparisons?.length && !!components(run).length &&
      <NewContrast key={run.id} run={run} onCreated={onCreated} />}
  </>;
}
