import { useI18n } from '../../core/preferences';
import type { Run } from '../../../../../customization/contract';
import type { Assessment, EfficiencyComparison, Selection } from '../../../../../customization/src/decision-contract';
import type { Execution } from '../../../../../customization/src/project-contract';
import { reviewComplete } from './caseLinks';
import { activityLabels } from './processLabels';
import { runHref } from './service';
import { ExecutionEvidence } from './ExecutionEvidence';
import { visibleEntries } from './diagnosisView';

export function selectionLabels(t: ReturnType<typeof useI18n>['t'], run: Run) {
  return {
    adopt: t('Adopt the candidate', '建议采用候选版'),
    keep: run.baselineId ? t('Keep the baseline', '建议保留对照版') : t('Keep the original', '建议保留原版'),
    alternatives: t('Both versions qualify', '两版均达标，可按偏好选择'),
    no_selection: run.policy === 'trial' ? t('Trial only', '仅供试用') : t('No version recommended', '暂无推荐版本'),
  } satisfies Record<Selection, string>;
}

// A package retry preserves the public assessment. Its private evidence and
// the reviewer's proposal stay sealed until the entire run is complete.
export function deliveryRetry(run: Run) {
  return run.phase === 'packaging' && (run.stage === 'failed' || run.stage === 'paused') &&
    (run.delivery?.status === 'failed' || run.delivery?.status === 'interrupted') &&
    (!run.acceptance || run.acceptance.status === 'completed');
}

export function NextAction({ run }: { run: Run }) {
  const { t } = useI18n();
  const done = reviewComplete(run.stage, run.acceptance);
  const next = done ? run.assessment?.next : run.nextAction;
  if (!next || run.conversation?.nextRunId || run.stage === 'cancelled' ||
    (next.action === 'deliver' && (done || deliveryRetry(run)))) return null;
  const reason = ![run.question, run.conclusion, run.error].includes(next.reason) && next.reason;
  if (next.action === 'finish') return reason ? <details className="text-xs text-muted" data-next-action="finish">
    <summary>{t('Why the run ended', '结束原因')}</summary>
    <p className="mt-1 whitespace-pre-wrap">{reason}</p>
  </details> : null;
  const actions = {
    collect_evidence: t('Collect missing evidence', '补充验收依据'),
    resolve_dispute: t('Resolve conflicting findings', '核对有争议的结果'),
    improve: t('Revise the candidate', '改进候选版本'),
    repair_execution: t('Resolve the execution issue', '处理执行故障'),
    ask_user: run.decision === 'alternatives' ? t('Choose a version', '选择版本') : t('Confirm requirements', '确认需求'),
    deliver: t('Verify the package', '核验交付包'),
  };
  const owners = { evaluator: t('Acceptance agent', '验收 Agent'), author: t('Customization agent', '定制 Agent'),
    service: 'HarnessGrad', user: t('You', '你') };
  return <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-sm" data-next-action={next.action}>
    <span className="text-xs text-muted">{t('Next step', '下一步')}</span>
    <strong className="font-medium">{actions[next.action]}</strong>
    <span className="text-xs text-muted">{t('Responsible', '负责人')} {owners[next.owner]}</span>
    {reason && <p className="flex-[1_1_22rem] whitespace-pre-wrap text-muted">{reason}</p>}
  </div>;
}

export function changeLabels(t: ReturnType<typeof useI18n>['t']) {
  return {
    fixed: t('Fixed', '修复'), regressed: t('Regressed', '退步'),
    unchanged: t('Unchanged', '未变'), unknown: t('Unknown', '未知'),
  };
}

function Efficiency({ rows }: { rows: EfficiencyComparison[] }) {
  const { t, language } = useI18n();
  const roles = { observation: t('Observation only', '仅作观察'), objective: t('Objective', '目标'), tradeoff: t('Trade-off', '取舍') };
  const statuses = {
    met: t('Met', '已达标'), unmet: t('Unmet', '未达标'), unverified: t('Unverified', '未核实'),
  };
  const format = (value: number, signed = false) => value.toLocaleString(language, {
    maximumSignificantDigits: 6, signDisplay: signed ? 'exceptZero' : 'auto',
  });
  return <>
    <dt className="text-xs text-muted">{t('Answer efficiency', '答题效率')}</dt>
    <dd className="grid min-w-0 gap-1 text-xs text-muted tabular-nums">
      <p>{t('Paired first answers · Baseline mean → Candidate mean · Lower is better',
        '同题首答均值 · 起始版 → 候选版 · 越低越好')}</p>
      {rows.map(({ metric, role, status, pairs, missing, before, after, delta, scope, target }) =>
        <div key={metric} className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <strong className="font-medium text-ink">{metric === 'durationMs' ? t('Duration (ms)', '耗时（毫秒）') : t('Model requests', '模型请求次数')}</strong>
          {pairs > 0 && before != null && after != null && <span className="text-ink">
            {format(before)} → {format(after)}{delta != null && ' (' + format(delta, true) + ')'}
          </span>}
          <span>{roles[role]}{target && role !== 'observation' && (role === 'objective'
            ? t(' · Reduce by at least ', ' · 至少减少 ') : t(' · Increase by at most ', ' · 最多增加 ')) + target}</span>
          {status !== 'observed' && <strong className={
            status === 'met' ? 'text-ok' : status === 'unmet' ? 'text-bad' : 'text-warn'}>{statuses[status]}</strong>}
          <span>{scope === 'initial' ? t('Initial validation pairs', '初始验收计划配对') : t('All comparable pairs', '全部可比配对')} {pairs}</span>
          {missing > 0 && <span className="text-warn">{t('Missing pairs', '缺少配对')} {missing}</span>}
        </div>)}
    </dd>
  </>;
}

function Fulfillment({ status, title }: { status: Assessment['fulfillment']; title?: string }) {
  const { t } = useI18n();
  const labels = {
    met: t('Met', '已满足'), unmet: t('Unmet', '未满足'),
    unverified: t('Unverified', '未核实'), notAssessed: t('Not assessed', '未评估'),
  };
  const tones = { met: 'text-ok', unmet: 'text-bad', unverified: 'text-warn', notAssessed: 'text-muted' };
  return <span className="inline-flex items-baseline gap-2">
    {title && <span>{title}</span>}
    <strong className={'font-medium ' + tones[status]}>{labels[status]}</strong>
  </span>;
}

export function RunAssessment({ run }: { run: Run }) {
  const { t } = useI18n();
  if (!run.assessment || (!reviewComplete(run.stage, run.acceptance) && !deliveryRetry(run))) return null;
  const { fulfillment, baseline, comparison, contribution, scope, gains, losses, independentGains, requirements } = run.assessment;
  const start = run.baselineId ? t('Baseline', '对照版') : t('Starting version', '起始版');
  const selected = run.selectedAttempt ?? run.acceptance?.candidate;
  const current = run.stage === 'unchanged' ? start : selected
    ? t('Revision ' + selected, '候选第 ' + selected + ' 版') : t('Candidate', '候选版');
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
  const gaps = [...new Set(run.assessment.gaps?.filter(Boolean))];
  return <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-4 gap-y-2 text-sm"
    aria-label={t('Run assessment', '运行评估')}>
    <dt className="text-xs text-muted">{t('Requirements', '需求满足情况')}</dt>
    <dd className="flex flex-wrap items-baseline gap-x-5 gap-y-1">
      {baseline && run.stage !== 'unchanged' && <Fulfillment title={start} status={baseline} />}
      <Fulfillment title={current} status={fulfillment} />
    </dd>
    {!compared && baseline && run.stage !== 'unchanged' && <>
      <dt className="text-xs text-muted">{t('Comparison', '版本对比')}</dt>
      <dd>{change}</dd>
    </>}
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
    {!!run.assessment.efficiency?.length && <Efficiency rows={run.assessment.efficiency} />}
    {!!gaps.length && <>
      <dt className="text-xs text-muted">{t('Evidence gaps', '证据缺口')}</dt>
      <dd className="min-w-0 text-warn">
        <p className="whitespace-pre-wrap">{gaps[0]}</p>
        {gaps.length > 1 && <details className="mt-1 text-xs">
          <summary>{t('Other gaps', '其他缺口')} {gaps.length - 1}</summary>
          <ul className="mt-1 grid list-disc gap-1 ps-5">{gaps.slice(1).map(item => <li key={item}>{item}</li>)}</ul>
        </details>}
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

export function ExecutionHistory({ run, trialExecutions }: { run: Run; trialExecutions?: string[] }) {
  const { t, language } = useI18n();
  const entries = visibleEntries(run).filter(entry =>
    !trialExecutions || entry.scope === 'development' && trialExecutions.includes(entry.id));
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
