import { useState } from 'react';
import type { Run } from '../../../../../customization/contract';
import { useI18n } from '../../core/preferences';
import { publicObservations } from './caseLinks';
import { caseAnswer } from './caseDiff';
import { AnswerBody } from './CustomizationCases';
import { FileContents } from './CustomizationFiles';
import { ExecutionDetails } from './RunAssessment';
import { activityLabels } from './processLabels';

type Observation = ReturnType<typeof publicObservations>[number];

function ObservationRow({ run, observation, reuses, duration }: {
  run: Run; observation: Observation; reuses: number; duration: (ms: number) => string;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const { id, number, row, side, entry } = observation;
  const { prompt, purpose, fileTask } = row.check;
  const focus = purpose !== '查看实际作答' && purpose;
  const answer = entry?.trialSubmission === 'verified' && (entry.status === 'completed' || entry.status === 'reused')
    ? caseAnswer(row[side], fileTask) : undefined;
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
  const missing = answer && entry?.trialEvidence?.missing;
  return <details id={id} data-observation={number} className="customization-revision-case"
    onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>
      <span className="grid min-w-0 flex-1 gap-1">
        <span className="flex flex-wrap items-baseline gap-x-3 gap-y-1 tabular-nums">
          <strong className="font-medium text-ink">{number}. {row.candidateNo
            ? t('Candidate ', '候选 ') + row.candidateNo : t('Baseline', '起始版')}</strong>
          <span className={!answer && entry && entry.status !== 'running' ? 'text-warn' : undefined}>{status}</span>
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
          {!!fileTask?.deliverables?.length && <p className="mt-2 text-xs text-muted">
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
      {entry && <div className="text-xs"><ExecutionDetails entry={entry} inline /></div>}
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
      <span className="badge">{t('Ungraded', '未评分')}</span>
    </h2>
    <p className="text-xs/5 text-muted">
      {t('These requests skip case review and grading. They do not count toward the trial plan or establish acceptance or improvement.',
        '这些请求只用于观察作答，未经验题和评分。结果不计入试用计划，不能据此认定通过验收或有所改善。')}
    </p>
    {rows.map(item => <ObservationRow key={item.id} run={run} observation={item}
      reuses={item.entry ? reuses.get(item.entry.id) ?? 0 : 0} duration={duration} />)}
  </section>;
}
