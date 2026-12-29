import Select from '../../components/primitives/Select';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { Run, Status } from '../../../../../customization/contract';
import { ApiError, postJson } from '../../core/http';
import { navigate } from '../../core/navigation';
import { useI18n } from '../../core/preferences';
import { useResource } from '../../core/resources';
import { ContrastResults } from './ContrastResults';
import { catalogPlugin, componentLabel, components } from './componentTypes';
import { legacyHarness, runHarnessLabel } from './answerHarness';
import { contrastInput, contrastPlan, replacements } from './contrastInput';
import { ContrastPreview, useContrastPreview } from './ContrastPreview';
import { beginSubmission, completeSubmission, type Submission } from './customizationOperations';
import { thinkingIssue } from './modelThinking';
import { catalogChanged, problem, projectStatusPath, runHref, runsPath, settingsSaved } from './service';

type Props = { run: Run; onCreated: (run: Run) => void };

function NewContrast({ run, onCreated }: Props) {
  const { t } = useI18n();
  const items = components(run);
  const status = useResource<Status>(projectStatusPath(run.id) + '&includeHistory=1', { timeoutMs: 12000 });
  const [edits, setEdits] = useState(new Map<string, string | null>());
  const [prune, setPrune] = useState(false);
  const [bare, setBare] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    window.addEventListener(catalogChanged, status.refresh);
    window.addEventListener(settingsSaved, status.refresh);
    return () => {
      window.removeEventListener(catalogChanged, status.refresh);
      window.removeEventListener(settingsSaved, status.refresh);
    };
  }, [status.refresh]);
  const rows = items.map(item => {
    const options = replacements(item, status.data?.catalog ?? [], run.harness);
    const id = edits.get(item.name);
    const unavailable = id && !options.some(option => option.id === id) ? id : undefined;
    return { item, options, unavailable };
  });
  const loading = status.loading || status.refreshing;
  const unavailable = !bare && rows.find(row => row.unavailable)?.unavailable;
  const plan = contrastPlan(items, edits, prune, status.data?.catalog);
  const harness = run.harness ?? legacyHarness;
  const missing = status.data?.harnesses && !status.data.harnesses.some(
    row => row.id === harness && row.versions.includes(run.harnessVersion));
  const issue = status.error ? problem(status.error, t('Could not load the component catalog.', '无法读取组件目录。'))
    : unavailable ? t(`${unavailable} is no longer available. Choose another action.`, `${unavailable} 已不可用，请重新选择。`)
    : !bare && plan.empty ? t('Keep at least one component.', '请保留至少一个组件。')
    : !bare && plan.conflict ? t(`Pruning would also remove ${plan.conflict}. Choose one action.`, `清理会移除待替换的 ${plan.conflict}，请保留一种操作。`)
    : !bare && plan.dependent ? t(`${plan.dependent} requires ${plan.dependency}.`, `${plan.dependent} 依赖 ${plan.dependency}，请一并移除或保留依赖。`)
    : status.data && !status.data.available ? status.data.problem || t('Service unavailable.', '定制服务不可用。')
    : missing ? t(`Restore ${runHarnessLabel(run)} to compare components.`, `请先恢复 ${runHarnessLabel(run)}，再对照组件。`)
    : status.data && thinkingIssue(status.data, harness, t, run);
  const input = contrastInput(run, bare ? { bare: true } : plan.variant);
  const preview = useContrastPreview(input, !loading && !issue && (bare || edits.size) ? status.data : undefined);
  const disabled = pending || !preview.components;
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled || request.current) return;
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
      window.dispatchEvent(new Event('customization-submission-change'));
    }
  }
  return <details id="customization-new-contrast" className="customization-goal-details min-w-0 text-sm">
    <summary className="text-accent-ink">{t('Compare component changes', '新建组件对照')}</summary>
    <form className="mt-3 grid min-w-0 gap-3 rounded-lg border border-line p-3 [overflow-wrap:anywhere]" onSubmit={submit}>
      <p className="text-xs text-muted">{t('Rerun the same cases on the same harness and model. Changes apply only to the new run.',
        '用相同底座、模型和用例重新对照，改动仅用于新运行。')}</p>
      <label className="flex items-start gap-2">
        <input className="mt-1" type="checkbox" checked={bare} disabled={pending}
          onChange={event => { setBare(event.currentTarget.checked); setError(''); }} />
        {t('Test the bare harness as a candidate. Disable all components for this run. Project selection stays unchanged.',
          '把裸底座作为候选实测。本次停用所有组件，项目选用保持不变。')}
      </label>
      {!bare && rows.map(({ item, options, unavailable }) => <div key={item.name} data-contrast-component={item.name} className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="min-w-0 flex-[1_1_14rem]">
          <span className="font-medium">{item.name}</span>
          <span className="ms-2 text-xs text-muted">{componentLabel(item.kind, t)}</span>
          {item.plugin && <span className="ms-2 text-xs text-muted">{item.plugin.name} {item.plugin.version}</span>}
          {item.origin && <details className="text-xs text-muted">
            <summary className="cursor-pointer hover:text-accent-ink">{t('Catalog version ', '目录版本 ')}{item.origin.version}</summary>
            <code>{item.origin.id}</code>
          </details>}
        </span>
        <Select aria-label={item.name} className="btn min-w-0 flex-[1_1_20rem]" disabled={pending || loading}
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
            ...(unavailable ? [{ value: 'replace:' + unavailable, label: t('Unavailable ', '已不可用 ') + unavailable, disabled: true }] : []),
            ...options.map(option => {
              const plugin = catalogPlugin(option);
              const detail = [plugin && plugin.name + ' ' + plugin.version, option.historical && t('Earlier release', '历史版本')];
              return { value: 'replace:' + option.id, label: t('Replace with ', '替换为 ') + option.id,
                detail: detail.filter(Boolean).join(t(', ', '，')) };
            }),
          ]} />
      </div>)}
      {!bare && !!plan.orphans.length && <label className="flex items-start gap-2">
        <input className="mt-1" type="checkbox" checked={prune} disabled={pending}
          onChange={event => { setPrune(event.currentTarget.checked); setError(''); }} />
        {t('Remove newly unused tools and services', '同时移除不再被引用的工具和服务')} {plan.orphans.join(t(', ', '、'))}
      </label>}
      {loading && <p className="text-xs text-muted" role="status">{t('Checking available versions…', '正在核对可用版本…')}</p>}
      {(status.error || error || unavailable || missing || preview.error) && <button type="button" className="btn btn--sm justify-self-start"
        disabled={pending || loading} onClick={() => { setError(''); status.refresh(); }}>
        {missing ? t('Recheck installed versions', '重新检查已安装版本') : t('Reload component catalog', '重新加载组件目录')}</button>}
      {(issue || error) && <p className="text-bad" role="alert">{issue || error}</p>}
      <ContrastPreview preview={preview} />
      <button className="btn btn--primary justify-self-start" type="submit" disabled={disabled}>
        {pending ? t('Submitting…', '正在提交…') : t('Start comparison', '开始对照')}
      </button>
    </form>
  </details>;
}

export function CustomizationContrasts({ run, onCreated }: Props) {
  return <>
    {!!run.contrasts?.length && <ContrastResults key={run.id} run={run} contrasts={run.contrasts} />}
    {run.stage === 'ready' && !!run.comparisons?.some(row => !row.observeOnly) && !!components(run).length &&
      <NewContrast key={run.id} run={run} onCreated={onCreated} />}
  </>;
}
