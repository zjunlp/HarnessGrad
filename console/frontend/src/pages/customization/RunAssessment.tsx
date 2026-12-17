import { useI18n } from '../../core/preferences';
import type { Run } from '../../../../../customization/contract';
import type { Execution } from '../../../../../customization/src/project-contract';
import { reviewComplete } from './caseLinks';
import { activityLabels } from './processLabels';
import { runHref } from './service';
import { ExecutionEvidence } from './ExecutionEvidence';
import { visibleEntries } from './diagnosisView';

export function changeLabels(t: ReturnType<typeof useI18n>['t']) {
  return {
    fixed: t('Fixed', '修复'), regressed: t('Regressed', '退步'),
    unchanged: t('Unchanged', '未变'), unknown: t('Unknown', '未知'),
  };
}

export function RunAssessment({ run }: { run: Run }) {
  const { t } = useI18n();
  if (!run.assessment || !reviewComplete(run.stage, run.acceptance)) return null;
  const { fulfillment, comparison, contribution, scope, gains, losses, independentGains, requirements } = run.assessment;
  const fulfilled = {
    met: t('Met', '已满足'), unmet: t('Unmet', '未满足'),
    unverified: t('Unverified', '未核实'), notAssessed: t('Not assessed', '未评估'),
  }[fulfillment];
  const change = {
    gain: t('Gains observed', '有改善'), loss: t('Losses observed', '有退步'),
    mixed: t('Both gains and losses', '既有改善也有退步'), tie: t('No change in results', '结果持平'),
    inconclusive: t('Inconclusive', '无法判定'), repeat: t('Repeat with unchanged content', '相同内容复测'),
    notCompared: t('Not compared', '未对照'),
  }[comparison];
  const usage = {
    observed: t('A changed component was accessed on a task with gains. Its effect remains uncertain.',
      '答题时访问了变动组件，但无法确认改善是否由它带来。'),
    unverified: t('The contribution of changed components is unverified.', '未核实变动组件的贡献。'),
    unchanged: t('Component content unchanged', '组件内容未变'),
    notCompared: t('Not compared', '未对照'),
  }[contribution];
  const scopeLabel = scope && {
    single: t('One component changed', '单个组件变动'),
    joint: t('Several components changed together', '多个组件同时变动'),
    sourceOnly: t('Only the source changed', '仅来源变化'),
    unchanged: t('No component changes', '组件无改动'),
  }[scope];
  const compared = run.stage !== 'unchanged' && comparison !== 'notCompared';
  return <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-4 gap-y-2 text-sm"
    aria-label={t('Run assessment', '运行评估')}>
    <dt className="text-xs text-muted">{t('Requirements', '需求满足情况')}</dt>
    <dd className={'font-medium ' + ({ met: 'text-ok', unmet: 'text-bad', unverified: 'text-warn', notAssessed: 'text-muted' })[fulfillment]}>
      {fulfilled}
    </dd>
    {compared && <>
      {requirements && <>
        <dt className="text-xs text-muted">{t('Changes by requirement', '逐项要求对比')}</dt>
        <dd className="flex flex-wrap items-baseline gap-x-4 gap-y-1 tabular-nums">
          {(Object.keys(requirements) as (keyof typeof requirements)[]).map(key =>
            <span key={key} className={key === 'regressed' && requirements[key] ? 'text-bad' :
              key === 'unknown' && requirements[key] ? 'text-warn' : undefined}>
              {changeLabels(t)[key]} {requirements[key]}
            </span>)}
          <span className="text-xs text-muted">{t('One requirement can change in both directions across cases.',
            '同一要求在不同用例上可能既有修复也有退步。')}</span>
        </dd>
      </>}
      <dt className="text-xs text-muted">{t('Comparison', '版本对比')}</dt>
      <dd className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-xs text-muted tabular-nums">
        <strong className="text-sm font-medium text-ink">{change}</strong>
        {comparison !== 'repeat' && <>
          <span>{t('Tasks with gains', '有改善的任务')} {gains}
            <span className="ms-1">{t(`(including ${independentGains} independent checks)`, `（其中独立验收 ${independentGains}）`)}</span>
          </span>
          <span>{t('Tasks with losses', '有退步的任务')} {losses}</span>
          {gains > 0 && losses > 0 && <span>{t('A task can appear in both counts.', '同一任务可同时计入两项。')}</span>}
        </>}
      </dd>
      <dt className="text-xs text-muted">{t('Component use', '组件使用线索')}</dt>
      <dd className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span>{usage}</span>
        {scopeLabel && !(scope === 'unchanged' && contribution === 'unchanged') &&
          <span className="text-xs text-muted">{scopeLabel}</span>}
      </dd>
    </>}
  </dl>;
}

export function ExecutionDetails({ entry, inline = false }: { entry: Execution; inline?: boolean }) {
  const { t } = useI18n();
  const { id, version, input, environment, components, grading, answerDigest, reusedFrom } = entry;
  const digests = [
    [t('Version', '版本'), version], [t('Input', '输入'), input],
    [t('Environment', '运行环境'), environment], [t('Components', '组件'), components],
    [t('Scoring', '评分方案'), grading], [t('Answer', '答卷'), answerDigest],
  ];
  return <details className="min-w-0 text-muted">
    <summary className="text-accent-ink">
      {inline && (entry.status === 'reused' ? t('Reused answer · ', '复用答卷 · ') : t('Answer execution · ', '答题执行 · '))}
      {t('Version', '版本')} <code>{version.slice(0, 12)}</code>
    </summary>
    <p className="mt-1">{t('Execution ID', '执行编号')} <code>{id}</code></p>
    <ExecutionEvidence entry={entry} />
    {reusedFrom && <p>
      <a className="me-2 text-accent-ink hover:underline" href={runHref(reusedFrom.runId)}>
        {t('Source run', '来源运行')} #{reusedFrom.runId.slice(0, 7)}
      </a>
      {t('Source execution', '来源执行')} <code>{reusedFrom.id}</code>
    </p>}
    <p className="mt-1 font-medium">SHA-256</p>
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
      {digests.map(([name, digest]) => digest && <div key={name} className="contents">
        <dt>{name}</dt><dd><code className="break-all">{digest}</code></dd>
      </div>)}
    </dl>
  </details>;
}

export function ExecutionHistory({ run }: { run: Run }) {
  const { t, language } = useI18n();
  const entries = visibleEntries(run);
  if (!entries?.length) return null;
  const { roles, duration } = activityLabels(t, run);
  const scopes = {
    development: t('Public trial', '公开试用'), validation: t('Validation', '验收用例'),
    regression: t('Regression', '回归用例'), ablation: t('Component comparison', '组件对照'),
    installation: t('Reinstall check', '重装检查'),
  };
  const statuses = {
    running: t('Running', '执行中'), completed: t('Completed', '已完成'),
    failed: t('Execution failed', '执行失败'), interrupted: t('Interrupted', '已中断'),
    reused: t('Reused answer', '复用答卷'),
  };
  const time = new Intl.DateTimeFormat(language, { dateStyle: 'short', timeStyle: 'medium', hour12: false });
  return <details className="customization-goal-details min-w-0 text-sm">
    <summary className="text-accent-ink">
      {t('Answer execution history', '答题执行记录')} {entries.length}
      {(['failed', 'interrupted', 'reused'] as const).map(state => {
        const count = entries.filter(entry => entry.status === state).length;
        return count > 0 && <span key={state} className="ms-3 text-xs text-muted">{statuses[state]} {count}</span>;
      })}
    </summary>
    <ol className="mt-2 grid max-h-96 min-w-0 gap-3 overflow-auto rounded-lg bg-inset p-3 text-xs [overflow-wrap:anywhere]">
      {entries.map(entry => {
        const { id, status, side, scope, revision, task, at, endedAt, reason } = entry;
        return <li key={id} data-execution-status={status} className="grid min-w-0 gap-1 border-s-2 border-line ps-3">
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
            <strong className="font-medium">{roles[side]}
              {revision > 0 && t(` · Requirements v${revision}`, ` · 需求版本 ${revision}`)}
            </strong>
            <span>{scopes[scope]}</span>
            <span className={status === 'failed' ? 'text-bad' : status === 'interrupted' ? 'text-warn' : 'text-muted'}>
              {statuses[status]}
            </span>
            <time className="text-muted tabular-nums">{time.format(at)}</time>
            {endedAt != null && endedAt >= at && status !== 'reused' &&
              <span className="text-muted tabular-nums">{duration(endedAt - at)}</span>}
          </div>
          <div className="flex flex-wrap gap-x-4 gap-y-1">
            <span>{task}</span>
            <ExecutionDetails entry={entry} />
          </div>
          {reason && <p className="whitespace-pre-wrap">{reason}</p>}
        </li>;
      })}
    </ol>
  </details>;
}
