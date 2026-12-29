import type { Run } from '../../../../../customization/contract';
import { useI18n } from '../../core/preferences';
import { Evidence } from './CustomizationAcceptance';
import { SourceLink } from './CustomizationFindings';
import { publicObservations, reviewComplete, showCase, unsealedCase } from './caseLinks';
import { runHref } from './service';
import type { ProcessItem, ProcessTab } from './processView';
import type { ProcessLabels } from './processLabels';
import { ExecutionHistory } from './RunAssessment';
import { Operations } from './TaskEnvironment';

export type Inspect = {
  run: Run;
  onOpen: (revision?: number) => void;
  onCase: (number: number) => void;
  onTab: (tab: ProcessTab) => void;
};

function safeLink(url?: string) {
  if (!url) return;
  try {
    const parsed = new URL(url);
    if (['https:', 'http:'].includes(parsed.protocol) && !parsed.username && !parsed.password) return parsed.href;
  } catch { /* Titles without a public link remain visible. */ }
}

function Materials({ item, run }: { item: ProcessItem; run: Run }) {
  const { t } = useI18n();
  const step = item.step;
  if (!step) return null;
  const sources = run.sources?.filter(s => s.id && step.sourceIds?.includes(s.id));
  const evidence = run.evidence?.filter(e => step.evidenceIds?.includes(e.id));
  return <>
    {step.catalogRead && <p className="font-mono text-xs">{step.catalogRead.id} / {step.catalogRead.path}</p>}
    {step.query && <p><span className="me-2 text-muted">{t('Query', '检索词')}</span>{step.query}</p>}
    {!!step.items?.length && <div className="grid min-w-0 gap-2">
      <h4>{t('Items', '相关条目')} {step.items.length}{step.total != null && step.total > step.items.length && ' / ' + step.total}</h4>
      {step.items.map((entry, index) => {
        const url = step.tool === 'recall_project' && entry.id ? runHref(entry.id) : safeLink(entry.url);
        return <div key={index} className="border-s-2 border-line ps-3">
          {url ? <a href={url} className="text-accent-ink hover:underline" target="_blank" rel="noopener noreferrer">{entry.title} ↗</a> : entry.title}
          <div className="text-xs text-muted">{[entry.provider, entry.id, entry.version].filter(Boolean).join(' / ')}</div>
          {entry.summary && <p className="mt-1 text-muted">{entry.summary}</p>}
        </div>;
      })}
    </div>}
    {!!sources?.length && step.tool === 'analyze_python' && <div className="text-xs text-muted">
      {t('Files available to the analysis', '本次分析可读取的资料')}</div>}
    {sources?.map(source => <div key={source.id} className="grid gap-1">
      <SourceLink run={run} source={source} />
      <p className="text-xs text-muted">{source.filename} {source.mediaType} {source.bytes != null && source.bytes.toLocaleString() + ' B'}</p>
      <p className="whitespace-pre-wrap">{source.excerpt}</p>
    </div>)}
    {evidence?.map(e => <section key={e.id} className="min-w-0">
      <h4>{e.title}</h4>
      {e.code && <details><summary>{t('Python code', '查看 Python 代码')}</summary><pre>{e.code}</pre></details>}
      <p className="whitespace-pre-wrap">{e.excerpt}</p>
      {run.attempts?.flatMap((a, i) => a.citations?.filter(c => c.evidenceId === e.id).map(c =>
        <p key={i + c.component + c.claim} className="text-muted">{t('Cited by revision ', '引用于第 ')}{i + 1}{t('', ' 版')} / {c.component} {c.claim}</p>) ?? [])}
    </section>)}
  </>;
}

export function ProcessDetails({ item, items, labels, time, onSelect, onOpen, onCase, onTab, run }: Inspect & {
  item: ProcessItem; items: ProcessItem[]; labels: ProcessLabels; time: Intl.DateTimeFormat; onSelect: (item: ProcessItem) => void;
}) {
  const { t } = useI18n();
  const { step, job, trial, caseNo, candidate } = item;
  const trialExecutions = trial?.executions ?? (step?.trialExecution ? [step.trialExecution] : undefined);
  const observation = trialExecutions && publicObservations(run).find(({ entry }) => entry && trialExecutions.includes(entry.id));
  const operation = item.events.find(event => event.trace?.operation)?.trace;
  const parent = items.find(x => x.id === item.parent);
  const children = items.filter(x => x.parent === item.id);
  const version = candidate ? run.attempts?.[candidate - 1] : undefined;
  const record = unsealedCase(run.comparisons, caseNo);
  const space = run.acceptance;
  const released = reviewComplete(run.stage, space);
  const visible = record && (record.kind !== 'validation' || released);
  const sameVersion = item.role === 'original' || !candidate || (run.selectedAttempt ?? 0) === candidate;
  const reason = step?.detail;
  const action = item.events[0]?.trace;
  const scope = item.events.find(event => event.trace?.fileGrading)?.trace?.fileGrading;
  const delivery = item.work === 'delivery' || action?.stage === 'packaging';
  const firstByte = item.events.find(e => e.trace?.state === 'receiving')?.trace?.durationMs;
  const proofs = released && space?.status === 'completed'
    ? space.proofs.filter(proof => proof.operationId === item.id) : [];
  const exchange = step?.tool === 'request_review'
    ? run.collaboration?.exchanges.find(row =>
      (step.candidate != null && row.candidate === step.candidate && Math.abs(row.requestedAt - step.startedAt) < 5000) ||
      (step.id && row.id === step.id))
    : undefined;
  const finding = step?.findingId ? run.findings?.find(row => row.id === step.findingId) : undefined;
  const fields = [
    [t('Activity', '操作说明'), step?.summary],
    [t('Review focus', '核查重点'), exchange?.focus],
    [t('Peer review reply', '验收 Agent 回复'), exchange?.reply],
    [t('Research finding', '研究判断'), finding?.claim],
    [t('Supporting evidence', '判断依据'), finding?.rationale],
    [t('Compared against', '参照版本'), step?.control == null ? undefined : step.control
      ? t('Revision ', '第 ') + step.control + t('', ' 版') : t('Baseline', '起始版')],
    [t('Understanding', '对需求的理解'), step?.understanding],
    [t('Reason and purpose', '依据与目的'), reason],
    [t('Expected change', '预期改善'), step && version?.hypothesis?.prediction],
    [t('Result', '操作结果'), step?.result],
    [t('Next', '下一步'), step?.next],
  ];
  const who = item.work === 'grading' ? t('Configured grading model', '评分模型配置') + ' · ' + (run.grader ?? run.planner) :
    item.work === 'answer' || item.role === 'original' || item.role === 'candidate' ? run.actor :
    item.role === 'planner' || item.tool === 'model' ? run.planner : undefined;
  return <section className="hg-operation grid min-w-0 content-start gap-3 text-sm/6" aria-label={t('Operation details', '操作详情')}>
    <div className="flex flex-wrap items-center gap-x-3 text-xs text-muted">
      <span>{labels.owner(item)}</span><span>{who}</span>
      <span>{labels.states[item.state]}</span>
      <time>{time.format(item.at)}{item.end != null && ' – ' + time.format(item.end)}</time>
      {item.end != null && <span>{labels.duration(item.end - item.at)}</span>}
    </div>
    <h3 className="font-semibold whitespace-pre-wrap">{labels.title(item)}</h3>
    {scope && <p className="flex flex-wrap gap-x-3 text-xs text-muted">
      <strong>{t('Planned checks', '计划核对范围')}</strong>
      {!!scope.declaredFiles && <span>{t('Files with content criteria', '有内容判据的文件')} {scope.filesWithCriteria}/{scope.declaredFiles}</span>}
      {!!scope.presenceOnly && <span>{t('No separate content check', '无需单独检查内容')} {scope.presenceOnly}</span>}
      {!!scope.uncheckedFiles && <span className="text-warn">{t('Files lacking criteria', '文件缺少判据')} {scope.uncheckedFiles}</span>}
      {scope.replyContent !== 'none' && <span>{scope.replyContent === 'ifSubmitted'
        ? t('Check reply if present', '如有正文则核对') : t('Check written reply', '核对答复正文')}</span>}
    </p>}
    {item.tool && <code className="text-xs text-muted">{item.tool}</code>}
    {fields.map(([title, value], index) => value && value !== labels.title(item) && <div key={index}>
      <h4 className="text-xs text-muted">{title}</h4>
      <p className="whitespace-pre-wrap">{value}</p>
    </div>)}
    {step && version && !!version.changes.length && <ul className="list-disc ps-5">
      {version.changes.map((text, i) => <li key={i}>{text}</li>)}
    </ul>}
    {job && <p>{t('Background task', '后台任务')} {job.tool} / {
      ({running:t('Running','运行中'),done:t('Completed','完成'),error:t('Failed','失败'),cancelled:t('Cancelled','已取消')})[job.status]
    } {job.endedAt != null && labels.duration(job.endedAt - job.startedAt)}</p>}
    {trial && <section className="grid min-w-0 gap-1 text-xs" data-trial-status={trial.status}>
      <h4 className="font-medium">{t('Background trial', '后台试用')} · {labels.trials[trial.status]}
        {trial.endedAt != null && ' · ' + labels.duration(trial.endedAt - trial.startedAt)}</h4>
      <code className="break-all text-muted">{trial.id}</code>
      {trial.summary && trial.summary !== step?.result && <p>{trial.summary}</p>}
    </section>}
    {operation?.operation && operation.tool && run.executionHistory?.some(entry =>
      entry.scope === 'development' && entry.operationId && entry.operationId === operation.parentId) &&
      <section>
        <h4 className="text-xs text-muted">{t('Operation', '操作')} #{operation.operation.sequence}</h4>
        <Operations calls={[{ ...operation.operation, tool: operation.tool }]} ordered={false} />
      </section>}
    {trialExecutions?.length ? <ExecutionHistory run={run} trialExecutions={trialExecutions} /> : null}
    {step?.reused && <p>{t('Reused an existing result', '沿用已有结果')}</p>}
    {action?.reusedFrom != null && <p>{action.reusedFrom ? t('Grade reused from revision ', '复用了以下版本的评分 ') + action.reusedFrom
      : t('Grade reused from baseline', '复用了起始版的评分')}</p>}
    {firstByte != null && <p>{t('Time to first byte', '等待首个响应字节')} {labels.duration(firstByte)}</p>}
    <Materials item={item} run={run} />
    <Evidence proofs={proofs} run={run} />
    <div className="flex flex-wrap gap-x-4 gap-y-1 text-accent-ink">
      {observation && <button type="button" onClick={() => showCase(observation.id)}>
        {t('View public observation', '查看公开观察')} {observation.number} · {t('Ungraded at execution', '执行时未评分')}
      </button>}
      {version && <button type="button" onClick={() => onOpen(candidate)}>{t('Changes in revision ', '查看改动，第 ')}{candidate}{t('', ' 版')}</button>}
      {!delivery && caseNo && visible && sameVersion && <button type="button" className="text-start" onClick={() => onCase(caseNo)}>
        {t('Case ', '查看用例 ')}{caseNo} {record.check.label}
      </button>}
      {item.work === 'acceptance' && run.acceptance && <button type="button" onClick={() => onTab('acceptance')}>{t('View review', '查看需求验收')}</button>}
      {version && !sameVersion && <button type="button" onClick={() => onTab('versions')}>{t('Compare revisions', '对照版本答卷')}</button>}
      {delivery && <button type="button" onClick={() => onTab('delivery')}>{t('View delivery', '查看交付检查')}</button>}
      {parent && <button type="button" onClick={() => onSelect(parent)}>{t('Parent action', '上级操作')} / {labels.title(parent)}</button>}
    </div>
    {!!children.length && <section className="grid min-w-0 gap-1">
      <h4 className="text-xs text-muted">{t('Related operations', '关联操作')} {children.length}</h4>
      {children.map(child => <button className="flex items-baseline justify-between gap-2 text-start text-sm hover:text-accent-ink" type="button" key={child.id} onClick={() => onSelect(child)}>
        <span>{labels.owner(child)} / {labels.title(child)}</span>
        <span className="shrink-0 text-xs tabular-nums text-muted">{child.end != null ? labels.duration(child.end - child.at) : labels.states[child.state]}</span>
      </button>)}
    </section>}
    {!!item.events.length && <details open={item.state === 'recorded' && item.events.length > 1}>
      <summary>{t('Activity records', '运行记录')} {item.events.length}</summary>
      {item.events.map((e,i) => <p key={i} className="mt-2 whitespace-pre-wrap">
        <time className="me-2 text-xs tabular-nums text-muted">{time.format(e.at)}</time>{labels.activityText(e)}</p>)}
    </details>}
  </section>;
}
