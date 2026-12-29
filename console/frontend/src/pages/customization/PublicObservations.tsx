import { useState } from 'react';
import type { DiagnosticObservation, Run } from '../../../../../customization/contract';
import { useI18n } from '../../core/preferences';
import { answerId, caseId, publicObservations, reviewComplete, showCase } from './caseLinks';
import { verdictLabel } from './EvaluationDetails';
import { caseAnswer } from './caseDiff';
import { AnswerBody, DiagnosticDetails } from './CustomizationCases';
import { FileContents } from './CustomizationFiles';
import { ExecutionDetails } from './RunAssessment';
import { activityLabels } from './processLabels';
import { ResearchLinks } from './CustomizationFindings';

type Observation = ReturnType<typeof publicObservations>[number];

function DiagnosticFindings({ item }: { item: DiagnosticObservation }) {
  const { t } = useI18n();
  return <>
    {item.postHoc?.map(grade => <span key={grade.request}
      className={grade.status === 'fail' ? 'text-bad' : 'text-muted'}>
      {t('Post-hoc grade', '事后补判')} · {verdictLabel(grade.status, t)}
    </span>)}
  </>;
}

export function ObservationSummary({ run, observations }: { run: Run; observations: Observation[] }) {
  const { t } = useI18n();
  const reviewed = reviewComplete(run.stage, run.acceptance)
    ? run.postHocAssessments ?? [] : [];
  if (!observations.length && !reviewed.length) return null;
  return <div className="grid gap-1 text-sm">
    {!!observations.length && <button type="button" className="justify-self-start text-start text-accent-ink hover:underline"
      onClick={() => showCase('customization-observations-heading')}>
      {t('Public observations', '公开观察')} {observations.length} · {t('Ungraded at execution', '执行时未评分')}
    </button>}
    {!!reviewed.length && <p>{t('Later checks, outside formal scores', '事后核对，不计入正式成绩')} {reviewed.length}</p>}
    {reviewed.map(item => {
      const observation = observations.find(o => o.diagnostic?.executionId === item.execution);
      const index = run.comparisons?.findIndex(row =>
        (item.repeat ? row.repetitions?.[item.repeat - 1] : row)?.executionIds?.[item.side] === item.execution) ?? -1;
      const target = observation?.id ?? (index >= 0 ? caseId(index + 1) : undefined);
      return <button key={item.author + item.request} type="button" disabled={!target}
        onClick={() => target && showCase(target, observation ? undefined : answerId(target, item.side, item.repeat))}
        className="flex flex-wrap items-baseline gap-2 justify-self-start text-start text-xs hover:underline">
        <span>{item.candidate ? t('Candidate ', '候选版 ') + item.candidate : t('Starting version', '起始版')}
          {' · '}{observation ? t('Observation ', '观察 ') + observation.number :
            index >= 0 ? t('Case ', '用例 ') + (index + 1) : item.caseId}
          {item.repeat && ' · ' + t('Repeat ', '复答 ') + item.repeat}</span>
        <span>{item.author === 'reviewer' ? t('Reviewer', '验收') : t('Development', '研发')}</span>
        <span className={item.status === 'fail' ? 'text-bad' : 'text-muted'}>
          {t('Post-hoc grade', '事后补判')} · {verdictLabel(item.status, t)}
        </span>
        <code className="break-all">{item.sourceRunId}/{item.execution}</code> {target && '↗'}
      </button>;
    })}
  </div>;
}

function ObservationRow({ run, observation, reuses, duration }: {
  run: Run; observation: Observation; reuses: number; duration: (ms: number) => string;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const { id, number, row, side, entry } = observation;
  const { prompt, purpose, fileTask } = row.check;
  const focus = purpose !== '查看实际作答' && purpose;
  const answer = caseAnswer(observation.submission, fileTask);
  const elapsed = entry?.endedAt != null && entry.endedAt >= entry.at && entry.status !== 'reused'
    ? entry.endedAt - entry.at : undefined;
  const ms = answer?.durationMs ?? elapsed;
  const status = !entry ? t('No public receipt', '暂无公开回执')
    : entry.status === 'running' ? t('Running', '执行中')
    : entry.failureOrigin === 'cancelled' ? t('Cancelled', '已取消')
    : entry.status === 'interrupted' ? t('Interrupted', '已中断')
    : entry.status === 'failed' ? t('Execution failed', '执行失败')
    : !answer ? t('Submission unverified', '答卷未核实')
    : entry.status === 'reused' ? t('Reused answer', '复用答卷') : t('Ran', '已执行');
  const missing = answer && !entry?.trialEvidence?.open ? entry?.trialEvidence?.missing : undefined;
  return <details id={id} data-observation={number} className="customization-revision-case"
    onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>
      <span className="grid min-w-0 flex-1 gap-1">
        <span className="flex flex-wrap items-baseline gap-x-3 gap-y-1 tabular-nums">
          <strong className="font-medium text-ink">{number}. {row.candidateNo
            ? t('Candidate ', '候选 ') + row.candidateNo : t('Baseline', '起始版')}</strong>
          <span className={!answer && entry && entry.status !== 'running' ? 'text-warn' : undefined}>{status}</span>
          {observation.diagnostic && <DiagnosticFindings item={observation.diagnostic} />}
          {answer && entry?.status === 'completed' && reuses > 0 &&
            <span>{t('Reused', '复用')} ×{reuses}</span>}
          {!!missing?.length && <span className="text-warn">{t('Missing files', '缺少文件')} {missing.length}</span>}
          {ms != null && <span className="ms-auto">{answer ? t('Original runtime', '原次用时') : t('Elapsed', '耗时')} {duration(ms)}</span>}
        </span>
        <span className={'text-sm text-ink ' + (open && focus ? 'whitespace-pre-wrap' : 'line-clamp-1')}>{focus || prompt}</span>
      </span>
    </summary>
    {open && <div className="grid min-w-0 gap-3 text-sm">
      <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted">
        <span>{t('Requirements v', '需求版本 ')}{row.revision}</span>
        {fileTask?.actorView === 'daily' && <span>{t('No extra delivery hints', '未附加交付要求')}</span>}
      </div>
      <div className="customization-file-columns">
        <section className="min-w-0">
          <h3 className="mb-1 font-medium">{t('Input', '输入')}</h3>
          <p className="max-h-52 overflow-auto whitespace-pre-wrap">{prompt}</p>
          <FileContents files={fileTask?.inputs} encodings={fileTask?.encodings} label={t('Input files', '输入文件')} />
          {!entry?.trialEvidence?.open && !!fileTask?.deliverables?.length && <p className="mt-2 text-xs text-muted">
            {t('Files to collect', '收集文件')} <code>{fileTask.deliverables.join(t(', ', '、'))}</code>
          </p>}
        </section>
        {answer && <section className="min-w-0">
          <h3 className="mb-1 font-medium">{t('Answer', '实际作答')}</h3>
          {!!missing?.length && <p className="mb-2 text-xs text-warn">
            {t('Missing files', '缺少文件')} <code>{missing.join(t(', ', '、'))}</code>
          </p>}
          {!answer.output && <p className="text-xs text-muted">{t('No text reply', '无答复正文')}</p>}
          <AnswerBody answer={answer} original={side === 'original'}
            skills={run.attempts?.[row.candidateNo - 1]?.skills} />
        </section>}
      </div>
      {entry?.reason && <p className="whitespace-pre-wrap text-muted">{entry.reason}</p>}
      <ResearchLinks run={run} check={row.check} />
      <DiagnosticDetails run={run} diagnostic={observation.diagnostic} answer={answer} />
      {entry && <div className="text-xs"><ExecutionDetails entry={entry} runId={run.id} inline /></div>}
    </div>}
  </details>;
}

export function PublicObservations({ run }: { run: Run }) {
  const { t } = useI18n();
  const rows = publicObservations(run);
  if (!rows.length) return null;
  // Reopening an existing answer leaves its original execution marked completed.
  // Count explicit reuse steps only, never file inspections or elapsed time.
  const reuses = new Map<string, number>();
  for (const step of run.steps ?? []) {
    if (step.tool === 'add_probe' && step.reused && step.trialExecution && step.outcome === 'done')
      reuses.set(step.trialExecution, (reuses.get(step.trialExecution) ?? 0) + 1);
  }
  const { duration } = activityLabels(t, run);
  return <section className="card grid min-w-0 gap-2 text-sm [overflow-wrap:anywhere]" id="customization-observations"
    aria-labelledby="customization-observations-heading">
    <h2 id="customization-observations-heading" tabIndex={-1} className="flex flex-wrap items-center gap-2 font-semibold">
      {t('Public observations', '公开观察')} {rows.length}
      <span className="badge">{rows.some(row => row.diagnostic?.postHoc?.length)
        ? t('Includes later checks', '含事后核对') : t('Ungraded at execution', '未评分（执行时）')}</span>
    </h2>
    <p className="text-xs/5 text-muted">
      {t('These requests had no grade at execution. They do not count toward the trial plan. Later judgments are shown separately and can reveal counterexamples.',
        '这些请求执行时未评分，不计入试用计划。事后补判单列，供核对反例。')}
    </p>
    {rows.map(item => <ObservationRow key={item.id} run={run} observation={item}
      reuses={item.entry ? reuses.get(item.entry.id) ?? 0 : 0} duration={duration} />)}
  </section>;
}
