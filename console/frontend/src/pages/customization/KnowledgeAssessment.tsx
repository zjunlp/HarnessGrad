import { useState } from 'react';
import type { KnowledgeFeedback, KnowledgeFinding, KnowledgeItem } from '../../../../../customization/src/knowledge-contract';
import { useI18n } from '../../core/preferences';
import { runHref } from './service';

export function findingLabel(finding: KnowledgeFinding, t: ReturnType<typeof useI18n>['t']) {
  return {
    duplicate: t('Possible duplicate', '可能重复'),
    conflict: t('Possible conflict', '可能冲突'),
    context_changed: t('Different or unverified conditions', '条件变化或待核对'),
    inactive: t('Inactive', '已停用'),
    failure: t('Failures recorded', '有失败记录'),
    mixed: t('Mixed results', '结果不一致'),
    not_applicable: t('Reported inapplicable', '有不适用反馈'),
  }[finding];
}

export function KnowledgeFlags({ item }: { item: KnowledgeItem }) {
  const { t } = useI18n();
  const findings = item.effectiveness?.findings.filter(value =>
    !(value === 'inactive' && item.state === 'inactive'));
  if (!findings?.length) return null;
  return <span className="text-warn">{findingLabel(findings[0], t)}{findings.length > 1 && ' +' + (findings.length - 1)}</span>;
}

export function KnowledgeAssessment({ item, feedback, busy }: {
  item: KnowledgeItem; feedback?: (result: KnowledgeFeedback | 'clear', reason?: string) => void; busy?: boolean;
}) {
  const { t } = useI18n();
  const [reason, setReason] = useState('');
  if (!item.effectiveness) return null;
  const { findings, reasons, related, uses, tests, references, observations, feedbackHistory, feedback: ratings } = item.effectiveness;
  const outcomes = {
    pass: t('Matched', '示例匹配'), mismatch: t('Mismatch', '示例不符'),
    completed: t('Completed', '执行完成'), error: t('Failed', '执行失败'),
  };
  const runLink = (runId: string) =>
    <a className="text-accent-ink" href={runHref(runId)} key={runId}>#{runId.slice(0, 7)}</a>;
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
    {!!references.length && <div className="flex flex-wrap gap-2">
      <span>{t('Runs using this version', '引用或使用此版本的运行')}</span>
      {references.map(runLink)}
    </div>}
    {item.script && !item.lastTest && <p>{t('No tests in this project. Testing is optional.', '本项目尚未试算，可按需进行。')}</p>}
    {!!observations.length && <details>
      <summary className="cursor-pointer text-accent-ink">{t('Script observations', '脚本试算与执行记录')} ({observations.length})</summary>
      <ol className="mt-2 grid gap-1">
        {observations.map(({ runId, at, operation, result, receipt }, i) =>
          <li key={receipt?.observationId ?? i} className="flex flex-wrap gap-2">
            {runLink(runId)}
            <span>{new Date(at).toLocaleString()}</span>
            <span>{operation === 'test' ? t('Test', '试算') : t('Application', '应用')}</span>
            <span>{outcomes[result]}</span>
            {receipt?.failure && <span>{receipt.failure}</span>}
            {receipt?.warning && <span>{t('Diagnostic output', '有诊断输出')}</span>}
            {receipt && <code>{receipt.observationId}</code>}
          </li>)}
      </ol>
    </details>}
    {!!feedbackHistory.length && <details>
      <summary className="cursor-pointer text-accent-ink">{t('Feedback and corrections', '反馈与更正')} ({feedbackHistory.length})</summary>
      <ol className="mt-2 grid gap-1">
        {feedbackHistory.map(({ runId, at, result, reason }, i) => <li key={i} className="flex flex-wrap gap-2">
          {runLink(runId)} <span>{new Date(at).toLocaleString()}</span>
          <span>{result === 'clear' ? t('Withdrawn', '已撤销') : result === 'effective'
            ? t('Effective', '有效') : t('Not applicable', '不适用')}</span>
          {reason && <span className="whitespace-pre-wrap">{reason}</span>}
        </li>)}
      </ol>
    </details>}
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
        <label className="field w-full">
          <span>{t('Optional reason saved with this project’s feedback history', '反馈或更正理由（可选，保留在本项目历史中）')}</span>
          <input className="input" value={reason} disabled={busy} onChange={event => setReason(event.target.value)} />
        </label>
        {runLink(item.scopeRunId)}
        {(['effective', 'not_applicable'] as const).map(value => <button key={value} type="button"
          className="btn btn--sm aria-pressed:bg-accent-soft aria-pressed:text-accent-ink"
          data-feedback={value} aria-pressed={ratings.current === value} disabled={busy || (ratings.current === value && !reason.trim())}
          onClick={() => feedback(value, reason.trim() || undefined)}>{value === 'effective' ? t('Effective', '有效') : t('Not applicable', '不适用')}</button>)}
        {ratings.current && <button type="button" className="btn btn--ghost btn--sm" disabled={busy}
          data-feedback="clear" onClick={() => feedback('clear', reason.trim() || undefined)}>{t('Undo feedback', '撤销反馈')}</button>}
      </div>}
    </div>
  </section>;
}
