import { useLayoutEffect, useRef, useState } from 'react';
import { Copyable } from '../../components/primitives/Feedback';
import { useI18n } from '../../core/preferences';
import type { Answer, Comparison, ManualRegrade, Run, Skill, Verdict } from '../../../../../customization/contract';
import type { DeliveryAttempt } from '../../../../../customization/src/delivery-contract';
import type { RepeatReading } from '../../../../../customization/src/case-plan-contract';
import { invalidFor, score } from '../../../../../customization/src/assessment-score';
import { comparisonOutcome, metricPairs } from '../../../../../customization/src/contrast-contract';
import { requiresIndependentCase } from '../../../../../customization/src/evaluation-contract';
import { caseGroup } from './acceptanceView';
import { components, deliveryConfigPaths, usageLabel } from './componentTypes';
import { answerId, caseId, pairedCases, releasedFieldReport, reviewComplete, visibleCases } from './caseLinks';
import { answerChecks, type AnswerCheck, CaseReviewLabel, CheckRecord, hasNewReference, hasReview } from './FieldChecks';
import { CustomizationAcceptance } from './CustomizationAcceptance';
import { finished } from './service';
import { FileContents } from './CustomizationFiles';
import { TaskEnvironmentReport } from './TaskEnvironment';
import { ServiceActivity } from './ServiceActivity';
import { caseAnswer } from './caseDiff';
import { CaseDifferences } from './CaseDifferences';
import { Grade, ProtocolDetails, Reassessment, verdictLabel } from './EvaluationDetails';
import { ScoringDetails } from './ScoringDetails';
import { RegradeCase } from './RegradeCase';
import { MetricChanges } from './MetricChanges';
import { ExecutionDetails } from './RunAssessment';
import { DeliveryEvidence, deliveryBlocked, DeliveryStatus } from './DeliveryReport';
import { TrialScope } from './TrialScope';

type Translate = ReturnType<typeof useI18n>['t'];

export function caseGroupLabel(group: ReturnType<typeof caseGroup>, t: Translate) {
  return {
    development: t('Public trials', '公开试用'),
    independent: t('Independent validation', '独立验收'),
    specified: t('Specified checks', '指定验收'),
    replay: t('Replayed validation', '验收复测'),
    validation: t('Validation case', '验收用例'),
    regression: t('Regression', '回归测试'),
    ablation: t('Component test', '组件对照'),
  }[group];
}

function ReviewNote({ row, confirmed }: { row: Comparison; confirmed: boolean }) {
  const { t } = useI18n();
  const { review } = row;
  if (!review) return null;
  const showCoverage = row.kind === 'validation' && row.source !== 'history';
  const independent = review.independentCoverage?.filter(item => confirmed && review.status === 'accept' && !invalidFor(row, item));
  const label = {
    accept: t('Case review passed', '审题通过'),
    revise: t('Case needs revision', '审题要求修改'),
    overlap: t('Not counted as independent', '未计入独立验证'),
    clarify: t('Clarification requested', '审题待澄清'),
  }[review.status];
  return <details className="customization-review text-xs" data-status={review.status} open={review.status !== 'accept'}>
    <summary>{label}
      {showCoverage && independent && <span className="ms-2 text-muted">
        {t('Independent coverage', '独立覆盖')} {independent.length}
      </span>}
      {showCoverage && review.novelCoverage && <span className="ms-2 text-muted">
        {t('New branches', '探索新分支')} {review.novelCoverage.length}
      </span>}
    </summary>
    <p className="mt-1 text-sm/6 whitespace-pre-wrap text-muted">{review.reason}</p>
    {review.literalBasis && <p className="mt-1 whitespace-pre-wrap">
      <strong className="me-2">{t('Basis for exact matching', '逐字匹配依据')}</strong>{review.literalBasis}
    </p>}
    {showCoverage && !!review.covers?.length && <>
      <p className="mt-2 font-medium">{t('Conditions checked by this task', '本题实际检查的条件')}</p>
      <ul className="mt-1 grid list-disc gap-1 ps-5">
        {review.covers.map((item, index) => <li key={index} className="whitespace-pre-wrap">
          {item}
          {independent?.includes(item) && <span className="ms-2 text-muted">{t('Independent coverage', '独立覆盖')}</span>}
          {review.novelCoverage?.includes(item) && <span className="ms-2 text-muted">{t('New branch', '新分支')}</span>}
        </li>)}
      </ul>
    </>}
  </details>;
}

function checkingOriginal(run: Run) {
  return run.stage === 'unchanged' || (run.stage === 'validating' && !run.skill && !run.skills?.length);
}

function Outcome({ row, active, originalOnly, excluded, checks }: {
  row: Comparison; active: boolean; originalOnly: boolean; excluded?: boolean; checks?: AnswerCheck[];
}) {
  const { t } = useI18n();
  if (checks?.some(hasReview)) return <CaseReviewLabel checks={checks} />;
  const outcome = comparisonOutcome(row);
  if (invalidFor(row)) return <span>{t('Excluded', '不计分')}</span>;
  if (row.grading && row.grading.status !== 'validated') return <span className="text-warn">
    {row.grading.status === 'invalid' ? t('Invalid method', '评分方法无效') : t('Validation error', '验证出错')}
  </span>;
  if (row.error) return <span className="text-warn">{t('Execution error', '执行出错')}</span>;
  if (row.reassessment?.outcome === 'unresolved') return <span className="text-warn">{t('Criterion unverified', '判据未核实')}</span>;
  if (row.review && !['accept', 'overlap'].includes(row.review.status))
    return <span className="text-warn">{t('Case disputed', '审题存疑')}</span>;
  if (outcome === 'conflict') return <span>{t('Same answer, conflicting scores', '答案相同，评分不一致')}</span>;
  if (excluded && row.original && row.candidate) return <span>{t('Outside comparison', '未计入对比')}</span>;
  if (outcome === 'gain') return <span className="text-ok">{t('Improved', '改善')}</span>;
  if (outcome === 'loss') return <span className="text-bad">{t('Regressed', '退步')}</span>;
  if (outcome === 'bothPass') return <span>{t('Both pass', '均通过')}</span>;
  if (outcome === 'bothFail') return <span className="text-bad">{t('Both fail', '均未通过')}</span>;
  if (active && ((!row.original && !row.candidateOnly) || (!row.candidate && !originalOnly)))
    return <span>{row.candidate ? t('Candidate answered · awaiting baseline', '候选已答 · 等待起始版')
      : row.original ? t('Baseline answered · awaiting candidate', '起始版已答 · 等待候选')
      : t('Pending', '等待结果')}</span>;
  if (!row.original && !row.candidate) return <span>{t('Not run', '未测')}</span>;
  if (!row.candidate && row.originalVerdict)
    return <span>{t('Baseline', '对照')} {verdictLabel(score(row, row.originalVerdict) ?? 'uncertain', t)}</span>;
  if (!row.original && row.candidateVerdict)
    return <span>{t('Candidate', '候选')} {verdictLabel(score(row, row.candidateVerdict) ?? 'uncertain', t)}</span>;
  return <span className="text-warn">{t('Unverified', '未核实')}</span>;
}

function Execution({ answer, skills }: { answer: Answer; skills?: Skill[] }) {
  const { t } = useI18n();
  const commands = answer.commands ?? [];
  const failed = commands.filter(command => command.exitCode !== null && command.exitCode !== 0);
  return <div className="mt-3 grid gap-1 text-xs text-muted">
    {answer.skillReads?.length ? answer.skillReads.map((name, i) => <span key={i} data-component-used={name}>
      {usageLabel(skills?.find(item => item.name === name), t)} <code>{name}</code>
    </span>)
      : answer.skillRead === true ? <span>{t('Agent component use confirmed', '已确认使用 Agent 组件')}</span>
      : answer.skillRead === false && !answer.executions?.length && <span>{t('No confirmed agent component use', '未确认使用 Agent 组件')}</span>}
    {answer.executions?.map(({ kind, component, entry, status }, i) => <div key={i}
      data-execution={kind} data-status={status} className="flex min-w-0 flex-wrap items-baseline gap-1.5">
      <span>{kind === 'mcp' ? t('MCP tool', 'MCP 工具') : kind === 'node' ? t('Node.js script', 'Node.js 脚本')
        : t('Python script', 'Python 脚本')}</span>
      <code className="break-all text-ink">{component}/{entry}</code>
      <span className={status === 'succeeded' ? 'text-ok' : status === 'failed' ? 'text-bad' : undefined}>
        {status === 'succeeded' ? t('Succeeded', '执行成功') : status === 'failed' ? t('Failed', '执行失败') : t('No result', '结果未知')}
      </span>
    </div>)}
    {commands.length > 0 && <details>
      <summary className="w-fit hover:text-accent-ink">
        {t('Commands', '执行命令')} {commands.length}
        {!!failed.length && <span className="ms-2 text-bad">{t('Failed', '失败')} {failed.length}</span>}
      </summary>
      <ol className="mt-2 grid gap-2 rounded-lg bg-inset p-2">
        {commands.map(({ command, exitCode }, index) => <li key={index} className="flex flex-wrap items-baseline gap-2">
          <code className="min-w-0 flex-[1_1_12rem] whitespace-pre-wrap text-ink">{command}</code>
          <span className={exitCode ? 'text-bad' : undefined}>
            {exitCode === null ? t('No exit code', '无退出码') : t('Exit', '退出码') + ' ' + exitCode}
          </span>
        </li>)}
      </ol>
    </details>}
  </div>;
}

export function AnswerBody({ answer, verdict, id, skills, original = false, reassessed, expected, repeatRecord, check }: {
  answer: Answer; verdict?: Verdict; id?: string; skills?: Skill[]; original?: boolean; reassessed?: Comparison; expected?: string;
  repeatRecord?: boolean; check?: AnswerCheck;
}) {
  const { t, language } = useI18n();
  const grade = verdict && <Grade verdict={verdict} reassessed={reassessed} answer={answer.output} expected={expected}
    scoring={reassessed?.check.scoring} artifacts={answer.artifacts} />;
  return <>
    <div className="text-sm/6 whitespace-pre-wrap" id={id}>{answer.output}</div>
    {answer.environment && <TaskEnvironmentReport report={answer.environment} />}
    <ServiceActivity service={answer.service} />
    <FileContents files={answer.artifacts} encodings={answer.artifactEncodings} label={t('Actual output files', '实际交付文件')} actual />
    {!!answer.extraArtifactCount && <p className="mt-2 text-xs text-warn">
      {t(`${answer.extraArtifactCount} additional files`, `另有 ${answer.extraArtifactCount} 个未要求的文件`)}
    </p>}
    {check && <div className="mt-3 border-t border-line pt-3"><CheckRecord check={check} /></div>}
    {check && hasNewReference(check) ? grade && <details className="customization-goal-details mt-2 text-sm">
      <summary className="text-xs text-muted">{t('System grade before reference review', '复核前的系统判分')}</summary>
      {grade}
    </details> : reassessed?.reassessment?.outcome === 'unresolved' ? <p className="mt-3 border-t border-line pt-3 text-warn">
      {t('Criterion unverified', '判据未核实')}
    </p> : verdict && <div className="mt-3 border-t border-line pt-3">
      {repeatRecord ? <h4 className="mb-1 text-xs text-muted">{t('Recorded grade', '原始判定')}</h4> : reassessed && <h4 className="mb-1 text-xs text-muted">
        {invalidFor(reassessed) ? t('Excluded from scoring', '本题不计分') : t('Effective grade', '生效判定')}
      </h4>}
      {grade}
    </div>}
    <div className="flex flex-wrap items-start justify-between gap-x-2">
      <Execution answer={answer} skills={skills} />
      {answer.usage && answer.usage.reportedRequests > 0 && <span className="mt-2 text-xs text-muted tabular-nums">
        {t('Input tokens', '输入 token')} {answer.usage.input.toLocaleString(language)} ·{' '}
        {t('Output tokens', '输出 token')} {answer.usage.output.toLocaleString(language)} ·{' '}
        {t('Requests reporting usage', '已上报用量的请求')} {answer.usage.reportedRequests}/{answer.usage.requests}
      </span>}
      <span className="mt-2 ms-auto text-xs text-muted tabular-nums">
        <Copyable value={answer.output} label={original ? t('Copy original answer', '复制原版回答') : t('Copy candidate answer', '复制候选回答')}>
          {(answer.durationMs / 1000).toLocaleString(language, { maximumFractionDigits: 1 })}{t('s', ' 秒')}
        </Copyable>
      </span>
    </div>
  </>;
}

function RepeatResult({ run, row, skills, round, number, reading, anchor, checks }: {
  run: Run; row: Comparison; skills?: Skill[]; round?: number; number: number; reading?: RepeatReading | null; anchor?: string;
  checks: AnswerCheck[];
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const details = useRef<HTMLDetailsElement>(null);
  // When a citation opens the final repeat, its answer can initially be
  // below the viewport. Scroll only after the lazy content has mounted.
  useLayoutEffect(() => {
    if (anchor && open && details.current?.querySelector('summary') === document.activeElement)
      details.current.scrollIntoView({ block: 'start' });
  }, [anchor, open]);
  const running = !round && !finished(run.stage) && run.executionHistory?.some(entry =>
    entry.status === 'running' && entry.id === row.executionIds?.[entry.side]);
  const side = row.candidate || row.executionIds?.candidate || row.candidateOnly ? 'candidate' : 'original';
  return <details ref={details} id={anchor && answerId(anchor, side, number)}
    className="min-w-0 border-t border-line py-2" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{t('Repeat ', '复答 ')}{number}{run.fieldReview ? ' / ' : ' · '}{running ? t('Running', '作答中')
      : checks.some(hasReview) ? <CaseReviewLabel checks={checks} /> : reading
      ? { pass: t('Passed', '通过'), fail: t('Failed', '未通过'), uncertain: t('Unverified', '未核实'),
        invalid: t('Invalid', '无效') }[reading.status]
      : reading === null ? t('No separate result recorded', '未单独计数')
      : <Outcome row={row} active={false} originalOnly={!row.candidate} />}</summary>
    {open && (row.original || row.candidate
      ? <Pair run={run} row={{ ...row, repetitions: undefined, candidateOnly: !row.original }}
          skills={skills} archived round={round} repeatRecord={reading !== undefined} checks={checks} />
      : row.error && <p className="error">{row.error}</p>)}
  </details>;
}

export function Pair({ run, row, skills, archived = false, delivery = false, revisions, round, number, repeatRecord, checks = [], onRegraded }: {
  run: Run; row?: Comparison; skills?: Skill[]; archived?: boolean; delivery?: boolean; round?: number;
  number?: number; repeatRecord?: boolean; checks?: AnswerCheck[];
  onRegraded?: (report: ManualRegrade) => void;
  revisions?: { before: string; after: string; beforeSkills?: Skill[] };
}) {
  const { t } = useI18n();
  const report = round ? run.rounds?.[round - 1] : run;
  const anchor = run.fieldReview && number && (round || !archived) ? caseId(number, round) : undefined;
  const released = reviewComplete(run.stage, run.acceptance) && reviewComplete(run.stage, report?.acceptance);
  if (row?.kind === 'validation' && !released) return null;
  const currentChecks = number ? checks.filter(check => !check.repeat) : checks;
  const priorReference = currentChecks.some(hasNewReference);
  const reviewedRepeats = checks.some(check => check.repeat && hasNewReference(check));
  const ablation = row?.kind === 'ablation' || Boolean(run.omitSkill || run.variant);
  const prompt = row ? row.check.prompt : run.trial;
  const files = row ? row.check.fileTask : run.fileTask;
  const hasInputs = files && Object.keys(files.inputs).length > 0;
  // A legacy file check stores the delivery description in check.expected.
  // Only a text criterion gives an exact reference for the written reply.
  const fileOnly = row && files && row.check.match === 'exact' &&
    !(row.grading?.methods ?? row.check.scoring?.criteria)?.some(method => method.kind === 'text' && !method.path);
  const expected = fileOnly ? undefined : row ? row.check.expected : run.expected;
  const unreferenced = files?.deliverables?.filter(path => !Object.hasOwn(files.outputs, path));
  const exact = row ? row.check.match === 'exact' : run.exact;
  const active = !archived && !finished(run.stage);
  const original = caseAnswer(row ? row.original : run.original, files);
  const candidate = caseAnswer(row ? row.candidate : run.candidate, files);
  const before = run.variant ? t('Before adjustment', '调整前') : ablation ? t('Full combination', '完整组合') : run.baselineId
    ? t('Baseline', '对照版') + ' #' + run.baselineId.slice(0, 7) : t('Before customization', '定制前');
  const candidateOnly = !original && (delivery || !revisions && row?.candidateOnly);
  const originalOnly = !candidateOnly && !revisions && !candidate && (archived && !!original || !archived && checkingOriginal(run));
  // A repeat can be withdrawn or conflict with another grade. Only the
  // service has the full grading contract and all execution receipts.
  const progress = number && row && report?.comparisons?.[number - 1] === row ?
    (row.kind === 'validation' ? report.acceptance?.casePlan : row.kind === 'development' && !round ? run.trialPlan : undefined)
      ?.progress : undefined;
  const readings = progress?.readings?.filter(item => item.comparison === number) ??
    (progress?.observedRepeats === 0 ? [] : undefined);
  const repeats = row?.repetitions?.flatMap((sample, index) => sample.kind === row.kind ?
    [{ sample, number: index + 1, reading: readings && (readings.find(item => item.repeat === index + 1) ?? null) }] : []);
  const failedRepeats = readings?.filter(item => item.status === 'fail').length ??
    repeats?.filter(({ sample }) => (!sample.review || sample.review.status === 'accept') &&
      (sample.candidate || sample.original) && score(sample, sample.candidate ? sample.candidateVerdict : sample.originalVerdict) === 'fail').length;
  const uncertainRepeats = readings?.filter(item => item.status === 'uncertain').length;
  const after = delivery ? t('Reinstalled version', '重装后') : run.variant ? t('After adjustment', '调整后') : ablation
    ? t('Without', '移除') + ' ' + (run.omitSkill || t('one component', '一个组件'))
      + (run.pruneUnusedTools ? t(' and unused tools or services', ' 及不再被引用的工具或服务') : '')
    : archived || run.stage === 'unchanged' ? t('Candidate', '候选版本') : t('After customization', '定制后');
  const labels = [
    revisions?.before ?? (originalOnly && !run.baselineId ? t('Original answer', '原版回答') : before),
    revisions?.after ?? after,
  ];
  const answers = [original, candidate];
  return <div className="grid min-w-0 gap-3">
    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
      <h3 className="text-sm font-semibold">{originalOnly || candidateOnly ? t('Input', '输入') : t('Shared input', '同一条输入')}</h3>
      {files?.actorView && <span className="text-xs text-muted">
        {files.actorView === 'daily' ? t('No extra delivery hints', '未附加交付要求') : t('Delivery instructions provided', '附带交付说明')}
      </span>}
      {row?.planId && <span className="text-xs text-muted">
        {t('Plan group', '计划分组')} <code>{row.planId}</code>
      </span>}
      {candidateOnly && !delivery && <span className="text-xs text-muted">{t('Selected version only', '仅选定版')}</span>}
      {row && <span className="text-xs text-muted">
        {row.check.inputSource && <>{row.check.inputSource === 'user' ? t('Your input', '用户输入')
          : t('Model-generated input', '模型拟题')} · </>}
        {{
          user: t('Your criteria', '用户判据'),
          agent: t('Model-generated criteria', '模型拟定判据'),
          reviewer: t('Reviewer criteria', '验收 Agent 判据'),
          history: t('From project history', '来自项目历史'),
        }[row.source]}
      </span>}
      {row?.check.purpose && <span className="text-xs text-muted">{row.check.purpose}</span>}
      {row?.review && !(run.policy === 'specified' && exact && row.source === 'user' &&
        row.review.status === 'accept' && !row.review.literalBasis) && <ReviewNote row={row}
          confirmed={!report?.coverage || !!number && report.coverage.some(item => item.independent.includes(number))} />}
    </div>
    {row && number !== undefined && <TrialScope row={row} />}
    {released && row?.check.protocol && <ProtocolDetails protocol={row.check.protocol} />}
    {released && !!row?.check.requirements?.length && <details className="customization-goal-details text-xs">
      <summary className="text-accent-ink">{t('Requirements graded', '本题判定项')} {row.check.requirements.length}</summary>
      <ul className="mt-2 grid list-disc gap-1 ps-4">
        {row.check.requirements.map((item, i) => <li key={i} className="whitespace-pre-wrap">{item}</li>)}
      </ul>
    </details>}
    <div className={expected ? 'customization-check' : undefined}>
      <div className="max-h-52 overflow-auto border-s-2 border-[var(--accent-line)] ps-3 text-sm/6 whitespace-pre-wrap" id={archived ? undefined : 'customization-input'}>
        {prompt}
      </div>
      {expected && <div className="rounded-lg border border-line bg-inset px-3 py-2">
        <h4 className="mb-1 text-xs font-medium text-muted">{exact ? t('Expected output (exact match)', '期望输出（精确匹配）')
          : t('Evaluation criteria', '判定标准')}</h4>
        {row?.check.requestedMatch === 'exact' && !exact && <p className="mb-1 text-xs text-muted">
          {t('Graded by criteria. The proposed exact match is for reference only.', '按判据评分，原拟逐字匹配仅供对照。')}
        </p>}
        <div className="max-h-44 overflow-auto text-sm/6 whitespace-pre-wrap" id={archived ? undefined : 'customization-expected-result'}>{expected}</div>
      </div>}
    </div>
    {files?.environment && <p className="text-xs text-muted">
      {t('Task environment', '任务环境')} <code className="break-all">{files.environment}</code>
    </p>}
    {files && (hasInputs || !!Object.keys(files.outputs).length) && <div className={hasInputs ? 'customization-file-columns' : undefined}>
      <FileContents files={files.inputs} encodings={files.encodings} label={t('Input files', '输入文件')} />
      <FileContents files={files.outputs} encodings={files.encodings} evaluators={files.evaluators}
        label={priorReference ? t('Reference files before review', '复核前的参考文件') : t('Expected output files', '预期交付文件')} />
    </div>}
    {files?.reply && <p className="text-xs text-muted">
      {t('Answer text', '答复正文')} · {{ required: t('Required', '必须提供'), optional: t('Optional', '可选'),
        forbidden: t('Not allowed', '禁止提供') }[files.reply]}
    </p>}
    {!!unreferenced?.length && <p className="text-xs text-muted">
      {t('Deliverables without a reference file', '未提供参考成品的交付文件')} <code>{unreferenced.join(t(', ', '、'))}</code>
    </p>}
    {row?.error && <p role="alert" className="error">{row.error}</p>}
    {row && (released || row.kind === 'development') && <ScoringDetails
      row={released ? row : { ...row, revisions: undefined }} labels={labels} Grade={Grade} />}
    {released && row?.reassessment && <Reassessment record={row.reassessment} labels={labels} answers={answers}
      expected={expected} scoring={row.check.scoring} />}
    {released && row && (!number || (archived && !round) || pairedCases(run, round)?.includes(number) !== false) &&
      <MetricChanges pairs={metricPairs(row)} />}
    {priorReference && <p className="text-xs text-muted">{t(
      'File comparisons use the original references. See the reviewed checks with each answer.',
      '文件差异按原参考文件展示，复核后的判项结果见各份答卷。',
    )}</p>}
    <CaseDifferences files={files} expected={exact ? expected : undefined}
      sources={answers.flatMap((answer, i) => answer ? [{ label: labels[i], answer }] : [])} />
    <div className={originalOnly || candidateOnly ? undefined : 'customization-comparison'}>
      {answers.map((answer, index) => {
        if (index ? originalOnly : candidateOnly) return null;
        const side = index ? 'candidate' : 'original';
        const executionId = !revisions && row?.executionIds?.[side];
        const entry = executionId && run.executionHistory?.find(item => item.id === executionId && item.side === side &&
          (released || item.scope !== 'validation'));
        const verdict = index ? row?.candidateVerdict : row?.originalVerdict;
        const check = currentChecks.find(item => item.side === side);
        const status = row?.reassessment?.outcome === 'unresolved' ? 'uncertain' : row && score(row, verdict);
        return <article key={index} id={anchor && answerId(anchor, side)} tabIndex={anchor ? -1 : undefined}
          data-verdict={check && hasNewReference(check) ? 'reviewed' : status ?? verdict?.status}
          className={'card customization-output ' + (index ? 'customization-output--candidate' : '')}>
          <h3 className="mb-3 border-b border-line pb-3 text-base font-semibold">{labels[index]}</h3>
          {entry && <div className="mb-2 text-xs">
            <ExecutionDetails entry={entry} inline />
            {!answer && entry.reason && <p className="text-warn">{entry.reason}</p>}
          </div>}
          {answer && files?.environment && answer.environment?.id !== files.environment && <p className="mb-2 text-xs text-warn">
            {answer.environment ? t('The report names a different environment.', '报告中的环境与本题环境不同。')
              : t('No environment report recorded.', '未记录环境实测报告。')}
          </p>}
          {answer ? <AnswerBody id={archived ? undefined : index ? 'customization-candidate' : 'customization-original'}
            answer={answer} expected={expected} original={!index} repeatRecord={repeatRecord} check={check}
            verdict={verdict} reassessed={released && (row?.grading || row?.reassessment) ? row : undefined}
            skills={index ? skills : revisions?.beforeSkills} />
            : <p className="py-6 text-center text-sm text-muted" role="status">
              {revisions ? t('No matching public answer for this revision.', '本版缺少匹配的公开试用回答。')
                : run.stage === 'paused' ? t('Paused', '已暂停')
                : entry && entry.status === 'interrupted' ? t('Interrupted', '执行中断')
                : entry && entry.status === 'failed' ? t('Execution failed', '执行失败')
                : active && !row?.error ? entry && entry.status === 'running' ? t('Running', '作答中') : t('Waiting for an answer…', '等待回答…')
                : t('No answer recorded.', '没有收到回答。')}
            </p>}
        </article>;
      })}
    </div>
    {!!repeats?.length && <details className="customization-goal-details min-w-0 text-sm" open={reviewedRepeats || !!failedRepeats || !!uncertainRepeats}>
      <summary className="text-accent-ink">{t('Same-input repeats', '同题复答')} {reviewedRepeats ? repeats.length : readings?.length ?? repeats.length}
        {!reviewedRepeats && !!failedRepeats && <span className="ms-3 text-bad">{t('Failed', '未通过')} {failedRepeats}</span>}
        {!reviewedRepeats && !!uncertainRepeats && <span className="ms-3 text-warn">{t('Unverified', '未核实')} {uncertainRepeats}</span>}
      </summary>
      {repeats.map(({ sample, number, reading }) => <RepeatResult key={number} run={run} row={sample}
        skills={skills} round={round} number={number} reading={reading} anchor={anchor}
        checks={checks.filter(check => check.repeat === number)} />)}
    </details>}
    {released && row && number && onRegraded &&
      <RegradeCase run={run} row={row} labels={labels} number={number} onRegraded={onRegraded} />}
  </div>;
}

export function RevisionCases({ run, rows, skills }: { run: Run; rows: Comparison[]; skills: Skill[] }) {
  const { t } = useI18n();
  const trials = rows.filter(row => row.kind === 'development');
  if (!trials.length) return null;
  return <div id="customization-revision-cases" className="grid min-w-0 gap-2">
    <h3 className="font-semibold">{t('Public trials for this revision', '本版公开试用')}</h3>
    <SavedCases run={run} rows={trials} skills={skills} />
  </div>;
}

function SavedCases({ run, rows, skills, round }: { run: Run; rows: Comparison[]; skills?: Skill[]; round?: number }) {
  const { t } = useI18n();
  const report = round ? run.rounds?.[round - 1] : run;
  const review = reviewComplete(run.stage, run.acceptance) ? report?.acceptance : run.acceptance;
  const pairs = round && pairedCases(run, round);
  const checks = answerChecks(round ? releasedFieldReport(run, round) : undefined);
  return <>{visibleCases(run.stage, rows, review).map(({ row, number }) => <details key={number}
      id={round ? caseId(number, round) : undefined} className="customization-revision-case">
      <summary>
        <span>{round && number + '. '}{caseGroupLabel(caseGroup(row, number, run.policy, report?.coverage), t)}</span>
        <strong className="min-w-0 font-medium text-ink">{row.check.label || row.check.prompt}</strong>
        <TrialScope row={row} compact />
        <span className="ms-auto shrink-0">
          <Outcome row={row} active={false} originalOnly={!row.candidate} excluded={!!pairs && !pairs.includes(number)} checks={checks.get(number)} />
        </span>
      </summary>
      <Pair run={run} row={row} skills={skills} archived round={round} number={number} checks={checks.get(number)} />
    </details>)}</>;
}

export function ReviewRounds({ run, standalone = false }: { run: Run; standalone?: boolean }) {
  const { t, language } = useI18n();
  if (!run.rounds?.length) return null;
  const time = new Intl.DateTimeFormat(language, { timeStyle: 'medium', hour12: false });
  return <details id="customization-rounds" className="customization-goal-details text-sm" open={standalone}>
    <summary className="text-accent-ink">{t('Prior review records', '历史核查记录')} {run.rounds.length}</summary>
    <ol className="mt-3 grid min-w-0 gap-4">
      {run.rounds.map(({ at, feedback, candidate, comparisons, acceptance }, index) => <li key={index} data-round={index + 1}
        className="grid min-w-0 gap-2 border-s-2 border-[var(--accent-line)] ps-3">
        <div className="flex flex-wrap items-center gap-3">
          <strong>{t(`Review ${index + 1}`, `第 ${index + 1} 轮复核`)}</strong>
          <span>{candidate === 0 ? t('Baseline', '对照版本') : t(`Revision ${candidate}`, `候选第 ${candidate} 版`)}</span>
          <time className="text-xs text-muted">{time.format(at)}</time>
        </div>
        {reviewComplete(run.stage, run.acceptance) && reviewComplete(run.stage, acceptance) && feedback &&
          <p className="whitespace-pre-wrap text-muted">{feedback}</p>}
        {acceptance && <CustomizationAcceptance run={run} space={acceptance} round={index + 1} />}
        <SavedCases run={run} rows={comparisons} round={index + 1} skills={run.attempts?.[candidate - 1]?.skills} />
      </li>)}
    </ol>
  </details>;
}

function deliveryFailed(run: Run, attempt: DeliveryAttempt) {
  return attempt.status === 'failed' || (attempt.report && deliveryBlocked(attempt.report)) ||
    attempt.install === 'fail' || attempt.smoke === 'fail' || attempt.remove === 'fail' ||
    visibleCases(run.stage, attempt.trials, run.acceptance).some(({ row }) => score(row, row.candidateVerdict) === 'fail');
}

function DeliveryRecord({ run, attempt, previous }: { run: Run; attempt: DeliveryAttempt; previous?: boolean }) {
  const { t, language } = useI18n();
  const checks = { install: t('Install', '安装'), smoke: t('Test run', '实测'), remove: t('Remove', '卸载') };
  const trials = visibleCases(run.stage, attempt.trials, run.acceptance);
  // Archived attempts omit the actual answer rows for reused samples.
  const reusedSamples = new Set(attempt.reused?.map(item => item.sample));
  let sample = 0;
  const sampleNumbers = attempt.trials?.map(() => {
    do { sample++; } while (previous && reusedSamples.has(sample));
    return sample;
  });
  const { archiveSha256, environmentSha256, packageSha256, startedAt, endedAt } = attempt;
  const digests = [[t('Archive', '压缩包'), attempt.report?.archiveSha256 ? undefined : archiveSha256], [t('Package contents', '交付内容'), packageSha256],
    [t('Environment', '运行环境'), environmentSha256]].filter(([, value]) => value);
  return <>
    {attempt.error && (previous || (run.error && run.error !== attempt.error)) &&
      <p className="mt-1 whitespace-pre-wrap text-bad">{attempt.error}</p>}
    {attempt.report && <DeliveryEvidence report={attempt.report} run={run} />}
    <div className="mt-3 flex flex-wrap items-center gap-3">
      {!attempt.report && (['install', 'smoke', 'remove'] as const).map(name => {
        const status = attempt[name];
        return <span key={name} data-check={name} data-status={status} className="inline-flex items-center gap-2">
          {checks[name]}
          <span className={'badge ' + (status === 'pass' ? 'badge--ok' : status === 'fail' ? 'badge--bad' : '')}>
            {status ? verdictLabel(status, t) : t('Not tested', '未测')}
          </span>
        </span>;
      })}
      {startedAt != null && <time className="text-xs text-muted">
        {new Date(startedAt).toLocaleString(language)}{endedAt != null && ' – ' + new Date(endedAt).toLocaleString(language)}
      </time>}
    </div>
    {!attempt.report && <p className="mt-1 text-xs text-muted">{t('No separate tool or permission checks recorded.',
      '没有单独的工具调用与权限验证记录。')}</p>}
    {!!digests.length && <details className="mt-2 text-xs text-muted">
      <summary>{t('Package and environment fingerprints', '交付包与运行环境摘要')} · SHA-256</summary>
      {digests.map(([label, value]) => <p key={label} className="mt-1">{label} <code>{value}</code></p>)}
    </details>}
    {attempt.reused?.map(({ sample, from }) => <p key={sample} className="mt-2 text-xs text-muted">
      {t('Sample ', '样例 ')}{sample}{t(' reused the pass from attempt ', ' 沿用已通过的结果，来自第 ')}{from}{t('', ' 次检查')}
    </p>)}
    {!!trials.length && <div className="mt-3 grid min-w-0 gap-2">
      <p className="text-xs text-muted">
        {t('Replays check the reinstalled package and add no independent cases.',
          '复跑公开试用只检查重装后的表现，不计入独立验收。')}
      </p>
      {trials.map(({ row, number: index }) => {
        const number = sampleNumbers?.[index - 1] ?? index;
        const status = row.error ? 'uncertain' : score(row, row.candidateVerdict);
        const reused = !previous && attempt.reused?.find(item => item.sample === number);
        return <details key={number} className="customization-revision-case" data-delivery-trial={number}
          data-status={status} open={status === 'fail' || trials.length === 1}>
          <summary>
            <span>{reused ? t('Reused', '复用') : t('Replay', '复测')} {number}</span>
            <strong className="min-w-0 font-medium text-ink">{row.check.label || row.check.prompt}</strong>
            <span className={'ms-auto shrink-0 ' + (status === 'fail' ? 'text-bad' : status === 'pass' ? 'text-ok' : 'text-muted')}>
              {row.error ? t('Execution error', '执行出错') : status ? verdictLabel(status, t)
                : !previous && !finished(run.stage) ? t('Pending', '等待结果')
                : row.candidate ? t('Unverified', '未核实') : t('Not tested', '未测')}
            </span>
          </summary>
          <Pair run={run} row={row} skills={components(run)} archived delivery />
        </details>;
      })}
    </div>}
  </>;
}

export function DeliveryChecks({ run, standalone = false }: { run: Run; standalone?: boolean }) {
  const { t } = useI18n();
  if (!run.delivery) return null;
  const { history = [], trial, assessment } = run.delivery;
  const latest = run.delivery.trials?.length || !trial ? run.delivery : { ...run.delivery, trials: [trial] };
  const configs = deliveryConfigPaths(run);
  const failed = deliveryFailed(run, latest);
  return <details id="customization-delivery" className="customization-goal-details text-sm" open={standalone}>
    <summary className={failed ? 'text-bad' : 'text-accent-ink'}>
      {failed ? t('Delivery check failed', '交付检查未通过') : t('Delivery checks', '交付检查')}
    </summary>
    {!!configs.length && <div className="mt-3 grid gap-1 text-muted">
      <p>{t('Review the configuration files at the ZIP root before merging them into your project.',
        '请先审阅 ZIP 根目录下的配置，再将所需内容合并到项目中。')}</p>
      {configs.map(({ archive, project }) => <div key={archive}><code>{archive}</code> → <code>{project}</code></div>)}
    </div>}
    {assessment && reviewComplete(run.stage, run.acceptance) &&
      (assessment.decision !== run.decision || assessment.conclusion !== run.conclusion) &&
      <details className="mt-2 text-xs text-muted">
        <summary>{run.fieldReview && run.acceptance?.field?.report?.withdrawn !== undefined
          ? t('Withdrawn assessment before delivery checks', '交付检查前的评估（已撤回）')
          : t('Assessment before delivery checks', '交付检查前的评估')}</summary>
        <p className="mt-1 whitespace-pre-wrap">{assessment.conclusion}</p>
      </details>}
    {!!history.length && <h4 className="mt-3 font-medium">{t('Latest attempt', '最新检查')} #{history.length + 1}</h4>}
    <DeliveryRecord run={run} attempt={latest} />
    {history.map((attempt, index) => {
      const failed = deliveryFailed(run, attempt);
      return <details className="mt-3 border-t border-line pt-2" key={index} data-delivery-attempt={index + 1}>
        <summary>{t('Earlier attempt', '历史检查')} #{index + 1}
          {attempt.status ? <span className="ms-2"><DeliveryStatus status={attempt.status} /></span>
            : failed && <span className="ms-2 text-bad">{t('Failed', '未通过')}</span>}
        </summary>
        <DeliveryRecord run={run} attempt={attempt} previous />
      </details>;
    })}
  </details>;
}

export function UnmeasuredProbes({ run }: { run: Run }) {
  const { t } = useI18n();
  const probes = run.unmeasuredProbes?.filter(row => row.kind === 'development');
  if (!probes?.length) return null;
  return <details className="customization-goal-details card min-w-0 text-sm" id="customization-unmeasured">
    <summary>{t('Supplementary diagnostics not measured', '未测的补充诊断')} {probes.length}</summary>
    <p className="my-2 text-xs text-muted">
      {t('No result for the selected version. These probes are excluded from totals and the recommendation.',
        '所选版本没有完整测量结果。这些诊断单独保留，不计入结果统计和采用建议。')}
    </p>
    {probes.map((row, i) => <details key={i} className="mt-2 min-w-0 rounded-lg bg-inset p-3">
      <summary className="text-accent-ink">{row.check.label || row.check.prompt}</summary>
      <div className="mt-3"><Pair run={run} row={row} skills={components(run)} archived /></div>
    </details>)}
  </details>;
}

export default function CustomizationCases({ run, onRegraded }: { run: Run; onRegraded: (report: ManualRegrade) => void }) {
  const { t } = useI18n();
  const [selected, setSelected] = useState('');
  const cases = visibleCases(run.stage, run.comparisons, run.acceptance);
  const rows = cases.map(item => item.row);
  // Inserting a public trial before validation must not change the visible case.
  // A replay can legitimately use the same prompt as another case.
  const counts = { development: 0, validation: 0, regression: 0, ablation: 0 };
  const keys = rows.map(item => item.kind + '-' + counts[item.kind]++);
  const explicit = keys.indexOf(selected);
  const attention = run.stage === 'ready' ? rows.findIndex(item => item.error ||
    score(item, item.candidateVerdict) !== 'pass' || (item.review && item.review.status !== 'accept')) : -1;
  const current = explicit >= 0 ? explicit : Math.max(0, attention);
  const row = rows[current];
  const active = !finished(run.stage);
  if (!row && (run.comparisons?.length || !run.trial || run.stage === 'waiting' && !run.original && !run.candidate)) return null;
  const paired = pairedCases(run);
  const checks = answerChecks(releasedFieldReport(run));
  const pairs = paired && new Set(paired);
  const outcomes = (run.assessment || run.fieldReview) && reviewComplete(run.stage, run.acceptance) ? [] :
    rows.filter(item => !item.review || ['accept', 'overlap'].includes(item.review.status)).map(comparisonOutcome);
  const improvements = outcomes.filter(item => item === 'gain').length;
  const regressions = outcomes.filter(item => item === 'loss').length;
  return <section className="grid min-w-0 gap-3" id="customization-cases" aria-labelledby="customization-cases-heading">
    <div className="flex flex-wrap items-center gap-3">
      <h2 className="text-base font-semibold" id="customization-cases-heading">
        {rows.length ? t('Case results', '用例结果') : t('Answer comparison', '回答对比')}
      </h2>
      {!!improvements && <span className="text-ok">{t('Improved', '改善')} {improvements}</span>}
      {!!regressions && <span className="text-bad">{t('Regressed', '退步')} {regressions}</span>}
      {reviewComplete(run.stage, run.acceptance) && (!run.policy || run.policy === 'independent') &&
        run.coverage?.some(requiresIndependentCase) && !run.coverage.some(item => item.independent.length) &&
        <span className="text-xs text-muted">{t('No independent case', '暂无独立用例')}</span>}
    </div>
    <div className={rows.length ? 'customization-case-grid' : undefined}>
      {!!rows.length && <div className="grid min-w-0 content-start gap-2" role="group" aria-label={t('Select a case', '选择用例')}>
        {cases.map(({ row: item, number }, index) => <button key={keys[index]} type="button" id={caseId(number)} data-kind={item.kind}
          className="customization-case" aria-pressed={current === index} onClick={() => setSelected(keys[index])}>
          <span className="flex flex-wrap items-center justify-between gap-x-2 text-xs text-muted">
            {number}. {caseGroupLabel(caseGroup(item, number, run.policy, run.coverage), t)}
            <Outcome row={item} active={active} originalOnly={checkingOriginal(run)} excluded={pairs && !pairs.has(number)} checks={checks.get(number)} />
          </span>
          <span className="line-clamp-2 text-sm font-medium">{item.check.label || item.check.prompt}</span>
          <TrialScope row={item} compact />
        </button>)}
      </div>}
      <Pair key={keys[current]} run={run} row={row} number={cases[current]?.number} checks={checks.get(cases[current]?.number)}
        skills={components(run)} onRegraded={onRegraded} />
    </div>
  </section>;
}
