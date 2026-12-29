import { useState } from 'react';
import { useI18n } from '../../core/preferences';
import { diagnosis, type IssueState } from './diagnosisView';
import { visibleCases } from './caseLinks';
import { CustomizationAnalysis } from './CustomizationAnalysis';
import { ExecutionDetails } from './RunAssessment';
import { activityLabels } from './processLabels';
import type { Inspect } from './ProcessDetails';

export function Diagnosis({ run, onTab, onCase, onOpen }: Inspect) {
  const { t, language } = useI18n();
  const [filter, setFilter] = useState<IssueState | 'all'>('all');
  const issues = diagnosis(run);
  const rows = visibleCases(run.stage, run.comparisons, run.acceptance);
  const labels = activityLabels(t, run);
  const states = {
    all: t('All issues', '全部异常'), open: t('Unresolved', '未确认恢复'), retrying: t('In progress', '正在处理'),
    waiting: t('Needs your input', '需要你确认'), blocked: t('Blocked', '已阻塞'), recovered: t('Recovered', '已恢复'),
  };
  const statuses = {
    completed: t('Answer received', '已收到答卷'), reused: t('Answer reused', '已复用答卷'),
    running: t('Running', '执行中'), failed: t('Execution failed', '执行失败'), interrupted: t('Interrupted', '已中断'),
  };
  const shown = filter === 'all' ? issues : issues.filter(issue => issue.state === filter);
  const time = new Intl.DateTimeFormat(language, { dateStyle: 'short', timeStyle: 'medium', hour12: false });
  return <section className="card grid min-w-0 gap-3 text-sm" id="customization-diagnosis">
    <h3 className="font-semibold">{t('Issues and retries', '异常与重试')}</h3>
    {!issues.length ? <p className="text-muted">{t('No visible issues recorded.', '暂无可查看的异常记录。')}</p> : <>
      <div className="flex flex-wrap gap-2" role="group" aria-label={t('Filter by resolution', '按处理状态筛选')}>
        {(Object.keys(states) as (keyof typeof states)[]).map(key => {
          const count = key === 'all' ? issues.length : issues.filter(issue => issue.state === key).length;
          if (!count && key !== filter) return null;
          return <button type="button" key={key} aria-pressed={filter === key} onClick={() => setFilter(key)}
            className="btn btn--ghost btn--sm aria-pressed:bg-accent-soft aria-pressed:text-accent-ink">
            {states[key]} {count}
          </button>;
        })}
      </div>
      <p className="text-xs text-muted">{t(
        'Linked retries count as one issue. Recovery confirms an answer was received. Check the task grade and tool outcomes separately.',
        '有明确关联的重试合并为一项。已恢复表示重新收到答卷，任务判定与工具调用结果分别核对。')}</p>
      <ol className="grid min-w-0 gap-3">
        {shown.map(({ state, attempts, item, failedRequests, message }) => {
          const first = attempts[0];
          const last = attempts.at(-1);
          const linked = last && rows.find(({ row }) => row.executionIds?.[last.side] === last.id);
          const event = item?.events.at(-1);
          return <li key={first?.id ?? item?.id ?? state} data-resolution={state} className="grid min-w-0 gap-2 border-t border-line pt-3">
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
              <strong className={state === 'recovered' ? 'text-ok' : 'text-warn'}>{states[state]}</strong>
              {first ? <span>{labels.roles[first.side]} · {first.task}</span> : item && <span>{labels.owner(item)} · {labels.title(item)}</span>}
              {!!failedRequests && <span>{t('Failed model requests', '失败的模型请求')} {failedRequests}</span>}
              {linked && <button type="button" className="text-accent-ink hover:underline" onClick={() => onCase(linked.number)}>
                {t('View case ', '查看用例 ')}{linked.number}
              </button>}
              {!first && item && <time className="text-xs text-muted">{time.format(item.at)}</time>}
            </div>
            {message && <p className="whitespace-pre-wrap">{message}</p>}
            {!first && item && <p className="whitespace-pre-wrap text-muted">
              {item.step?.result ?? item.step?.detail ?? (event ? labels.activityText(event) : labels.states[item.state])}
            </p>}
            {attempts.map((attempt, i) => {
              const failed = attempt.scope === 'development' ? attempt.trace?.calls.filter(call => call.status === 'failed') : [];
              return <section className="grid min-w-0 gap-1 border-s-2 border-line ps-3 text-xs" key={attempt.id}>
                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                  <strong>{i ? t('Retry ', '重试 ') + i : t('First attempt', '首次尝试')}</strong>
                  <time className="text-muted">{time.format(attempt.at)}</time>
                  <span>{statuses[attempt.status]}</span>
                  {attempt.receipt?.cleanupPending && <span className="text-warn">{t('Cleanup pending', '待清理')}</span>}
                </div>
                {attempt.reason && <p className="whitespace-pre-wrap">{attempt.reason}</p>}
                {failed?.map(call => <p className="text-warn" key={call.id}>{t('Tool failed', '工具失败')} #{call.id}{' '}
                  <code>{call.component ? [call.component, call.entry].filter(Boolean).join('/') : call.command ?? call.kind}</code>
                  {call.issue && ' · ' + call.issue}{call.exitCode != null && t(' · Exit ', ' · 退出码 ') + call.exitCode}
                </p>)}
                <ExecutionDetails entry={attempt} runId={run.id} />
              </section>;
            })}
          </li>;
        })}
      </ol>
    </>}
    <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-accent-ink">
      <button type="button" onClick={() => onTab('process')}>{t('View timeline', '查看过程记录')}</button>
      <button type="button" onClick={() => onTab('experiments')}>{t('View all attempts', '查看全部尝试')}</button>
      {run.delivery && <button type="button" onClick={() => onTab('delivery')}>{t('View delivery', '查看交付检查')}</button>}
    </div>
    <CustomizationAnalysis run={run} onOpen={onOpen} />
  </section>;
}
