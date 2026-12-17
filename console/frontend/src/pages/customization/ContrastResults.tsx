import { Fragment, useState } from 'react';
import Select from '../../components/primitives/Select';
import { useI18n } from '../../core/preferences';
import type { Run, Verdict } from '../../../../../customization/contract';
import { effectiveStatus } from '../../../../../customization/src/assessment-score';
import { contrastScope, type ComponentObservation, type RepeatSummary } from '../../../../../customization/src/contrast-contract';
import { caseId, showCase } from './caseLinks';
import { contrastCases, outcomes, repeatCount, type Contrast, type Outcome } from './contrastView';
import { Pair } from './CustomizationCases';
import { MetricChanges, RepeatMeasurements } from './MetricChanges';

function Observation({ names, ms, details, absent, status }: {
  names: string[]; ms?: number; details?: ComponentObservation[]; absent: boolean; status?: Verdict['status'];
}) {
  const { t, language } = useI18n();
  return <td className="p-2 align-top">
    {status && <span className="mb-1 block text-xs font-medium">
      {{ pass: t('Pass', '通过'), fail: t('Fail', '未通过'), uncertain: t('Unverified', '未核实') }[status]}
    </span>}
    {details?.length ? details.map(({ name, access, calls }) => <div key={name}>
      <code>{name}</code>
      <div className="flex flex-wrap gap-x-2 text-xs text-muted">
        {access === 'loaded' && <span>{t('Instructions loaded', '已加载指令')}</span>}
        {access === 'read' && <span>{t('Read', '已读取')}</span>}
        {!!calls?.succeeded && <span>{t('Calls succeeded', '调用成功')} × {calls.succeeded}</span>}
        {!!calls?.failed && <span className="text-bad">{t('Calls failed', '调用失败')} × {calls.failed}</span>}
        {!!calls?.unknown && <span>{t('Unknown result', '结果未知')} × {calls.unknown}</span>}
      </div>
    </div>) : names.length ? <code>{names.join(t(', ', '、'))}</code>
      : <span className="text-muted">{ms == null ? t('No data', '无记录')
        : absent ? t('Not installed', '未安装') : t('No usage observed', '未观察到使用')}</span>}
    {ms != null && <span className="mt-0.5 block text-xs text-muted tabular-nums">
      {ms < 1000 ? ms.toLocaleString(language) + t(' ms', ' 毫秒')
        : (ms / 1000).toLocaleString(language, { maximumFractionDigits: 2 }) + t(' s', ' 秒')}
    </span>}
  </td>;
}

function Repeats({ summary, labels }: { summary: RepeatSummary; labels: Record<Outcome, string> }) {
  const { t } = useI18n();
  return <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-xs text-muted" data-repeat-count={repeatCount(summary)}>
    <span>{t('Replays including this run', '同题复测（含本次）')} × {repeatCount(summary)}</span>
    {summary.varied && <strong className="text-warn">{t('Outcomes varied', '结果有波动')}</strong>}
    {outcomes.map(key => summary[key] > 0 && <span key={key}>{labels[key]} {summary[key]}</span>)}
    {summary.scoringConflict && <span className="text-warn">
      {t('Identical answers received conflicting grades. Affected pairs count as inconclusive.',
        '同一回答出现不同评分，冲突的对照已计入未判定。')}
    </span>}
    <RepeatMeasurements metrics={summary.metrics} />
  </div>;
}

type Filter = Outcome | 'all' | 'varied' | 'conflict';

function Report({ run, contrast }: { run: Run; contrast: Contrast }) {
  const { t } = useI18n();
  const { candidate, report } = contrast;
  const [filter, setFilter] = useState<Filter>('all');
  const [open, setOpen] = useState<number>();
  const scope = report.scope ?? contrastScope(report.changes);
  const remove = !!report.changes.length && report.changes.every(c => c.action === 'remove');
  const labels: Record<Filter, string> = {
    all: t('All cases', '全部用例'),
    gain: remove ? t('Improved after removal', '移除后改善') : t('Improved', '改善'),
    loss: remove ? t('Regressed after removal', '移除后退步') : t('Regressed', '退步'),
    bothPass: t('Both passed', '均通过'), bothFail: t('Both failed', '均未通过'),
    unresolved: t('Inconclusive', '未判定'), varied: t('Outcomes varied', '结果有波动'),
    conflict: t('Scoring conflicts', '评分冲突'),
  };
  const actions = { add: t('Added', '新增'), remove: t('Removed', '移除'), replace: t('Replaced', '替换'), edit: t('Edited', '修改') };
  const parts: Record<string, string> = {
    source: t('source', '来源'), instructions: t('instructions', '指令'), entry: t('entry', '入口'),
    files: t('files', '文件'), dependencies: t('dependencies', '依赖'), runtime: t('runtime', '运行环境'), order: t('order', '指令顺序'),
  };
  const checks = contrastCases(run, contrast);
  const matching = (key: Filter) => checks.filter(row => key === 'all' ? true
    : key === 'varied' ? row.repeats?.varied
    : key === 'conflict' ? row.scoringConflict || row.repeats?.scoringConflict : row.outcome === key);
  const available: Filter[] = ['all', ...outcomes, 'varied', 'conflict'];
  const active = matching(filter).length ? filter : 'all';
  const before = report.control ? t('Revision ', '候选版 ') + report.control : t('Before adjustment', '调整前');
  const after = report.control ? t('Revision ', '候选版 ') + candidate : t('After adjustment', '调整后');
  const attempt = run.attempts?.[candidate - 1];
  return <section className="grid min-w-0 gap-3 border-t border-line pt-3" data-contrast={candidate} data-scope={scope}>
    <header className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
      <h4 className="font-medium">{before} → {after}</h4>
      {scope === 'joint' && <span className="text-xs text-warn">
        {t('Several components changed together. The result applies to the combination.',
          '多项同时改动，只能比较组合效果。')}
      </span>}
      {scope === 'sourceOnly' && <span className="text-xs text-warn">
        {t('Only the source changed. No content or runtime changes were detected.',
          '仅来源变化，未检测到内容或运行配置差异。')}
      </span>}
      {scope === 'unchanged' && <span className="text-xs text-muted">{t('No component changes recorded.', '未记录组件改动。')}</span>}
    </header>
    {!!report.control && attempt?.reason && <p className="text-sm whitespace-pre-wrap">
      <span className="me-2 text-xs text-muted">{t('Reason for this revision', '改动依据')}</span>{attempt.reason}
    </p>}
    {!!report.changes.length && <ul className="grid gap-1 text-sm">
      {report.changes.map(change => <li key={change.name} className="flex flex-wrap items-baseline gap-x-2">
        <span>{actions[change.action]}</span>
        <code>{change.name}</code>
        <span className="text-xs text-muted">{change.parts.map(key => parts[key] ?? key).join(t(', ', '、'))}</span>
        {(change.before || change.after) && <details className="text-xs text-muted">
          <summary className="cursor-pointer hover:text-accent-ink">{t('Catalog ID', '目录 ID')}</summary>
          <code>{change.before}{change.before && change.after && ' → '}{change.after}</code>
        </details>}
      </li>)}
    </ul>}
    {!!checks.length && <>
      {checks.length > 1 && <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t('Filter cases', '筛选用例')}>
        {available.map(key => {
          const count = matching(key).length;
          if (!count) return null;
          return <button key={key} type="button" className="btn btn--sm aria-pressed:bg-accent-soft aria-pressed:text-accent-ink"
            aria-pressed={active === key} onClick={() => { setOpen(undefined); setFilter(key); }}>
            {labels[key]} {count}
          </button>;
        })}
      </div>}
      <table className="w-full table-fixed text-start text-sm">
        <thead className="text-xs text-muted"><tr>
          <th className="w-[30%] p-2 text-start">{t('Case and answers', '用例与回答')}</th>
          <th className="w-[20%] p-2 text-start">{t('This run', '本次结果')}</th>
          <th className="p-2 text-start">{before}</th>
          <th className="p-2 text-start">{after}</th>
        </tr></thead>
        <tbody>{matching(active).map(row => {
          const expanded = open === row.example;
          const pairId = 'customization-pair-' + report.control + '-' + candidate + '-' + row.example;
          const title = row.comparison.check.label || row.comparison.check.prompt;
          return <Fragment key={row.example}>
            <tr className="border-t border-line" data-outcome={row.outcome}>
              <th scope="row" className="p-2 text-start align-top font-normal">
                <button type="button" className="grid w-full gap-1 text-start text-accent-ink hover:underline"
                  aria-controls={report.control ? expanded ? pairId : undefined : caseId(row.example)}
                  aria-expanded={report.control ? expanded : undefined}
                  onClick={() => report.control ? setOpen(expanded ? undefined : row.example) : showCase(caseId(row.example))}>
                  <span className="line-clamp-2">{row.example}. {title}</span>
                  <span className="text-xs">{expanded ? t('Hide answers', '收起回答') : t('View answers', '查看回答')}</span>
                </button>
              </th>
              <td className={'p-2 align-top ' + (row.outcome === 'gain' ? 'text-ok' : row.outcome === 'loss' ? 'text-bad' : '')}>
                {row.scoringConflict ? t('Same answer, conflicting scores', '答案相同，评分不一致') : labels[row.outcome]}
              </td>
              <Observation names={row.before} ms={row.beforeMs} details={row.observations?.before}
                status={effectiveStatus(row.comparison, 'original')}
                absent={!!report.changes.length && report.changes.every(c => c.action === 'add')} />
              <Observation names={row.after} ms={row.afterMs} details={row.observations?.after}
                status={effectiveStatus(row.comparison, 'candidate')} absent={remove} />
            </tr>
            {(!!row.metrics?.length || row.repeats) && <tr><td colSpan={4} className="px-2 pb-3">
              <MetricChanges pairs={row.metrics} />
              {row.repeats && <Repeats summary={row.repeats} labels={labels} />}
            </td></tr>}
            {expanded && <tr><td id={pairId} colSpan={4} className="p-2 pb-4">
              <Pair run={run} row={row.comparison} skills={attempt?.skills} archived
                revisions={{ before, after, beforeSkills: run.attempts?.[report.control - 1]?.skills }} />
            </td></tr>}
          </Fragment>;
        })}</tbody>
      </table>
      <p className="text-xs text-muted">
        {t('Usage covers changed components only. Missing traces cannot rule out use. A single run cannot establish a stable effect.',
          '仅列出变动组件的记录。未观察到使用不代表未使用。单次结果无法排除模型波动。')}
      </p>
    </>}
  </section>;
}

export function ContrastResults({ run, contrasts }: { run: Run; contrasts: Contrast[] }) {
  const { t } = useI18n();
  const [selected, setSelected] = useState<number>();
  const chosen = contrasts.findIndex(item => item.candidate === run.selectedAttempt);
  const index = selected !== undefined && contrasts[selected] ? selected : chosen >= 0 ? chosen : contrasts.length - 1;
  const replays = contrasts.flatMap(item => item.report.control ? [] : contrastCases(run, item));
  return <details id="customization-contrasts" className="customization-goal-details min-w-0 text-sm [overflow-wrap:anywhere]">
    <summary className="text-accent-ink">
      {t('Component comparisons', '组件对照结果')} {contrasts.length}
      {replays.some(row => row.repeats?.varied) && <span className="ms-2 text-xs text-warn">{t('Outcomes varied', '复测有波动')}</span>}
      {replays.some(row => row.repeats?.scoringConflict || row.scoringConflict) &&
        <span className="ms-2 text-xs text-warn">{t('Scoring conflicts', '评分冲突')}</span>}
    </summary>
    <div className="mt-3 grid min-w-0 gap-3">
      {contrasts.length > 1 && <Select className="btn max-w-full justify-self-start"
        aria-label={t('Select a comparison', '选择组件对照')} value={index}
        onValueChange={value => setSelected(Number(value))} detailsInMenu
        options={contrasts.map(({ candidate, report }, value) => ({
          value, label: (report.control ? t('Revision ', '候选版 ') + report.control : t('Baseline', '起始版'))
            + ' → ' + t('Revision ', '候选版 ') + candidate,
          detail: report.changes.map(c => c.name).join(t(', ', '、')),
        }))} />}
      <Report key={index} run={run} contrast={contrasts[index]} />
    </div>
  </details>;
}
