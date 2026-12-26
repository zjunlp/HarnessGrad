import type { KnowledgeFeedback, KnowledgeFinding, KnowledgeItem } from '../../../../../customization/src/knowledge-contract';
import { useI18n } from '../../core/preferences';
import { runHref } from './service';

export function findingLabel(finding: KnowledgeFinding, t: ReturnType<typeof useI18n>['t']) {
  return {
    duplicate: t('Possible duplicate', '可能重复'),
    conflict: t('Possible conflict', '可能冲突'),
    stale: t('Review needed', '需重新复核'),
    inactive: t('Inactive', '已停用'),
    failure: t('Failures recorded', '有失败记录'),
    mixed: t('Mixed results', '结果不一致'),
    repeat_issue: t('Check repeat results', '复测需核对'),
    not_applicable: t('Reported inapplicable', '有不适用反馈'),
  }[finding];
}

export function KnowledgeFlags({ item }: { item: KnowledgeItem }) {
  const { t } = useI18n();
  const findings = item.effectiveness?.findings.filter(value =>
    !(value === 'inactive' && item.state === 'inactive') && !(value === 'stale' && item.state === 'review'));
  if (!findings?.length) return null;
  return <span className="text-warn">{findingLabel(findings[0], t)}{findings.length > 1 && ' +' + (findings.length - 1)}</span>;
}

export function KnowledgeAssessment({ item, feedback, busy }: {
  item: KnowledgeItem; feedback?: (result: KnowledgeFeedback | 'clear') => void; busy?: boolean;
}) {
  const { t } = useI18n();
  if (!item.effectiveness) return null;
  const { findings, reasons, related, uses, tests, tasks, feedback: ratings } = item.effectiveness;
  const recorded = tests.pass + tests.mismatch + tests.error + uses.completed + uses.error + uses.referenced;
  return <section className="grid min-w-0 gap-2 rounded-lg border border-line p-3 text-xs [overflow-wrap:anywhere]"
    data-knowledge-assessment={item.id}>
    <h4 className="font-medium">{t('Evidence for this version', '本版本使用情况')}</h4>
    {!!findings.length && <div className="flex flex-wrap gap-2">
      {findings.map(value => <span key={value} className="badge badge--warn">{findingLabel(value, t)}</span>)}
    </div>}
    {!!related.length && <ul className="grid gap-1">
      {related.map(row => <li key={row.id + '/' + row.version}>
        <span className="me-2 text-muted">{findingLabel(row.relation, t)}</span>{row.title} v{row.version}
      </li>)}
    </ul>}
    {!!recorded && <div className="grid gap-1 text-muted">
      {item.script ? <p>{t('Script completed', '执行完成')} {uses.completed} / {t('Errors', '出错')} {uses.error}</p>
        : <p>{t('Referenced', '引用')} {uses.referenced}</p>}
      {item.script && <p>{t('Test matches', '示例匹配')} {tests.pass} / {t('Mismatches', '不匹配')} {tests.mismatch}
        {' / '}{t('Errors', '出错')} {tests.error}</p>}
    </div>}
    {tasks.total ? <>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span>{t('Related runs', '关联运行')} {tasks.runs}</span>
        <span>{t('Baseline first answers passed', '原版首答通过')} {tasks.original}/{tasks.total}</span>
        <span>{t('Candidate first answers passed', '候选首答通过')} {tasks.candidate}/{tasks.total}</span>
        <span>{t('Improved', '改善')} {tasks.improved}</span>
        <span>{t('Regressed', '退步')} {tasks.regressed}</span>
        {item.publicResult && <a className="text-accent-ink" href={runHref(item.publicResult.runId)}>
          {t('View run', '查看关联记录')}</a>}
      </div>
      {(['original', 'candidate'] as const).map(side => {
        const repeat = tasks.repeats?.[side];
        if (!repeat) return null;
        return <div key={side} className="flex flex-wrap gap-x-3 gap-y-1">
          <span>{side === 'original' ? t('Baseline repeats', '原版复测') : t('Candidate repeats', '候选复测')}</span>
          <span>{t('Passed', '通过')} {repeat.pass}</span>
          <span className={repeat.fail ? 'text-bad' : ''}>{t('Failed', '失败')} {repeat.fail}</span>
          <span>{t('Unverified', '未核实')} {repeat.uncertain}</span>
          <span>{t('Invalid', '无效')} {repeat.invalid}</span>
        </div>;
      })}
      <p className="text-muted">{t('Paired public trials measure the whole candidate. They cannot isolate the effect of this entry.',
        '成对公开试用反映整套方案的表现，无法单独归因于此条目。')}</p>
    </> : <p className="text-muted">{t('No paired public results yet.', '暂无成对公开试用结果。')}</p>}
    {!!reasons.length && <details>
      <summary className="cursor-pointer text-accent-ink">{t('Assessment details', '查看判断依据')}</summary>
      <ul className="mt-2 grid list-disc gap-1 ps-4 text-muted">
        {reasons.map((reason, i) => <li key={i}>{reason}</li>)}
      </ul>
    </details>}
    <div className="flex flex-wrap items-center gap-2 border-t border-line pt-2">
      <span className="me-auto text-muted">{t('Feedback', '反馈')} / {t('Effective', '有效')} {ratings.effective}
        {' / '}{t('Not applicable', '不适用')} {ratings.notApplicable}</span>
      {feedback && <div className="flex flex-wrap items-center gap-1" role="group" aria-label={t('Feedback for this run', '本次运行反馈')}>
        <a href={runHref(item.scopeRunId)} className="me-1 text-accent-ink">#{item.scopeRunId.slice(0, 7)}</a>
        {(['effective', 'not_applicable'] as const).map(value => <button key={value} type="button"
          className="btn btn--sm aria-pressed:bg-accent-soft aria-pressed:text-accent-ink"
          data-feedback={value} aria-pressed={ratings.current === value} disabled={busy || ratings.current === value}
          onClick={() => feedback(value)}>{value === 'effective' ? t('Effective', '有效') : t('Not applicable', '不适用')}</button>)}
        {ratings.current && <button type="button" className="btn btn--ghost btn--sm" disabled={busy}
          data-feedback="clear" onClick={() => feedback('clear')}>{t('Undo feedback', '撤销反馈')}</button>}
      </div>}
    </div>
  </section>;
}
