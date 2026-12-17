import { useState } from 'react';
import { useI18n } from '../../core/preferences';
import { useResource } from '../../core/resources';
import type { Run, ResearchEvidence, Source } from '../../../../../customization/contract';
import type { AcceptanceCheck, AcceptanceCondition, AcceptanceProof, AcceptanceSpace } from '../../../../../customization/src/acceptance-contract';
import { conditionTitle } from '../../../../../customization/src/acceptance-contract';
import { invalidFor } from '../../../../../customization/src/assessment-score';
import { findingAnswer, findingExpected, LineEvidence } from './EvaluationDetails';
import { caseAnswer } from './caseDiff';
import { FindingMeasurement } from './ScoringDetails';
import { RequirementSource } from './RequirementSource';
import { SavedPassage, SourceLink } from './CustomizationFindings';
import { evidenceScope, groupEvidence } from './acceptanceView';
import { caseId, reviewComplete, showCase } from './caseLinks';
import { AcceptancePlan } from './CasePlans';
import { changeLabels } from './RunAssessment';
import { runsPath } from './service';

type Props = { run: Run; space: AcceptanceSpace; round?: number; standalone?: boolean };
type Translate = ReturnType<typeof useI18n>['t'];

function evidenceLabel(kind: string, t: Translate) {
  const labels: Record<string, string> = {
    comparison: t('Case result', '用例结果'),
    inspect_component: t('Component inspection', '组件核对'),
    check_evidence: t('Independent source', '独立核对资料'),
    inspect_citation: t('Source check', '引用核对'),
    inspect_execution: t('Task execution record', '答题执行记录'),
    inspect_research: t('Source access by the main agent', '主 Agent 的资料访问记录'),
    verify_python: t('Offline calculation', '离线复算'),
    probe_script: t('Offline script test', '离线脚本实测'),
    review: t('Reviewer assessment', '验收判断'),
  };
  return Object.hasOwn(labels, kind) ? labels[kind] : t('Check', '核对记录');
}

function phaseLabel(status: AcceptanceSpace['status'], t: Translate) {
  return {
    preparing: t('Preparing checks', '正在准备核对'), prepared: t('Checks prepared', '已准备好核对任务'),
    running: t('Checking results', '正在核对结果'), completed: t('Review complete', '本轮核对结束'),
    waiting: t('Needs your input', '需要你确认'),
  }[status];
}

function ProgressCounts({ space, compact = false }: { space: AcceptanceSpace; compact?: boolean }) {
  const { t } = useI18n();
  const progress: NonNullable<AcceptanceSpace['progress']> = space.progress ?? {
    conditions: space.conditions.length, cases: space.cases.length, proofs: space.proofs.length,
  };
  return <div className="flex min-w-0 flex-wrap items-baseline gap-x-4 gap-y-1 text-xs text-muted tabular-nums">
    {compact && <strong className="font-medium text-ink">{t('Acceptance', '需求验收')} / {phaseLabel(space.status, t)}</strong>}
    {compact && progress.reviewed != null && progress.conditions > 0
      ? <span>{t('Conditions reviewed', '已提交验收意见')} {progress.reviewed}/{progress.conditions}</span>
      : <span>{t('Conditions', '核对条件')} {progress.conditions}</span>}
    {!compact && <span>{space.casePlan ? t('Cases created', '已创建用例') : t('Planned cases', '计划用例')} {progress.cases}</span>}
    {progress.reviewedCases != null && <span>{t('Case review passed', '验题通过')} {progress.reviewedCases}</span>}
    {progress.rejectedDrafts != null && (!compact || progress.rejectedDrafts > 0) &&
      <span>{t('Drafts returned', '退回题稿')} {progress.rejectedDrafts}</span>}
    {progress.answers ? <span>
      {t('Answers received', '已收到答卷')} · {t('Baseline', '起始版')} {progress.answers.original}
      {space.candidate > 0 && t(' · Revision ' + space.candidate + ' received ' + progress.answers.candidate,
        ' · 候选第 ' + space.candidate + ' 版 ' + progress.answers.candidate)}
    </span> : progress.executedCases != null && <span>{t('Answers received', '已收到答卷')} {progress.executedCases}
      {progress.executedCases > 0 && (space.candidate ? t(' · Revision ' + space.candidate, ' · 候选第 ' + space.candidate + ' 版')
        : t(' · Baseline', ' · 起始版'))}</span>}
    {progress.gradedCases != null && <span>{t('Cases graded', '已判定用例')} {progress.gradedCases}</span>}
    {!compact && <span>{t('Evidence records', '依据记录')} {progress.proofs}</span>}
    {progress.lastKind && <span>{t('Latest check', '最近核对')} / {evidenceLabel(progress.lastKind, t)}</span>}
  </div>;
}

export function AcceptanceProgress({ run }: { run: Run }) {
  if (!run.acceptance || reviewComplete(run.stage)) return null;
  return <ProgressCounts space={run.acceptance} compact />;
}

function CheckDetails({ run, round, proof }: Pick<Props, 'run' | 'round'> & { proof: AcceptanceProof }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const url = runsPath + '/' + encodeURIComponent(run.id) + '/acceptance/' + (round ?? 0) +
    '/checks/' + encodeURIComponent(proof.id);
  const check = useResource<AcceptanceCheck>(open ? url : null);
  return <details onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className="text-accent-ink">{t('Check and output', '查看检查方式与输出')}</summary>
    {open && (check.data ? <div className="mt-2 grid min-w-0 gap-1.5">
      {check.data.code && <pre className="max-h-64 overflow-auto rounded-md bg-panel p-2" tabIndex={0}>
        <code>{check.data.code}</code>
      </pre>}
      {check.data.script && <code className="break-all">{check.data.script}</code>}
      <div className="grid min-w-0 gap-1 text-muted">
        <span>{t('Expected stdout', '预期标准输出')}</span>
        <code className="max-h-40 overflow-auto whitespace-pre-wrap break-all text-ink">{JSON.stringify(check.data.expected)}</code>
        <span>{t('Actual stdout', '实际标准输出')}</span>
        {check.data.stdout === undefined ? t('No output recorded', '未记录输出') :
          <code className="max-h-40 overflow-auto whitespace-pre-wrap break-all text-ink">{JSON.stringify(check.data.stdout)}</code>}
      </div>
    </div> : check.error ? <p className="text-muted">
      {t('Execution details unavailable', '执行详情不可用')}
      <button type="button" className="ms-2 text-accent-ink" onClick={check.refresh}>{t('Retry', '重试')}</button>
    </p> : <span role="status">{t('Loading…', '正在读取…')}</span>)}
  </details>;
}

function CaseDesign({ run, space, round }: Props) {
  const { t } = useI18n();
  if (!space.cases.length) return null;
  const rows = round ? run.rounds?.[round - 1]?.comparisons : run.comparisons;
  const stages = { input: t('Input', '设计输入'), answer: t('Expected answer', '推导预期'), review: t('Case review', '验题') };
  return <details className="min-w-0 text-xs">
    <summary className="text-accent-ink">{t('Case design and revisions', '用例设计与返工')} ({space.cases.length})</summary>
    <ol className="mt-2 grid min-w-0 gap-3 rounded-lg bg-inset p-3">
      {space.cases.map(item => {
        const target = item.comparison && rows?.[item.comparison - 1] && caseId(item.comparison, round);
        const result = item.comparison && space.proofs.find(p => p.kind === 'comparison' && p.comparison === item.comparison);
        return <li key={item.id} className="grid min-w-0 gap-1">
          <div className="flex flex-wrap items-baseline gap-x-2">
            <strong className="font-medium">{item.id} / {item.purpose}</strong>
            {target ? <button type="button" aria-controls={target} className="text-accent-ink hover:underline"
              onClick={() => showCase(target)}>{t('Case', '用例')} {item.comparison}</button>
              : <span className="text-muted">{t('No linked case', '未关联执行用例')}</span>}
          </div>
          <p className="text-muted">{t('Planned conditions', '计划核对')} {item.conditionIds.join(', ')}
            {result && <span className="ms-3">{t('Confirmed coverage', '验题确认覆盖')} {result.conditionIds.join(', ') || '—'}</span>}
          </p>
          {item.rejections?.map(({ stage, reason }, i) => <p key={i} className="whitespace-pre-wrap">
            <span className="me-2 text-muted">{t('Returned', '退回')} {i + 1} / {stages[stage]}</span>
            {reason ?? t('Details unavailable', '详情不可用')}
          </p>)}
        </li>;
      })}
    </ol>
  </details>;
}

function SourceRecord({ run, source, item, version }: {
  run: Run; source: Source; item: ResearchEvidence; version?: number;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const when = new Date(item.at);
  const claim = version && run.attempts?.[version - 1]?.citations?.find(c => c.evidenceId === item.id)?.claim;
  return <details onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className="cursor-pointer text-accent-ink">
      {item.kind === 'document' ? t('Saved document', '已保存原件') : t('Passage read', '读取的正文片段')}
      {Number.isFinite(when.getTime()) && <> <time dateTime={when.toISOString()}>{when.toLocaleTimeString()}</time></>}
      {claim ? <span className="ms-2 text-ink">{claim}</span> : null}
    </summary>
    <div className="mt-1 grid gap-1">
      <SourceLink source={source} run={run} />
      {open && item.kind === 'passage' && <SavedPassage run={run} evidence={item} />}
    </div>
  </details>;
}

export function Evidence({ proofs, run, round, condition }: Pick<Props, 'run' | 'round'> &
  { proofs: AcceptanceProof[]; condition?: AcceptanceCondition }) {
  const { t } = useI18n();
  if (!proofs.length) return null;
  // A read and a citation can reference exactly the same retained passage.
  // Show the passage once per condition while keeping both review records.
  const cited = proofs.filter(proof => condition?.proofIds?.includes(proof.id));
  const primary = cited.length ? cited : proofs;
  const other = proofs.filter(proof => !primary.includes(proof));
  const materials = new Map<string, AcceptanceProof>();
  for (const proof of [...primary, ...other]) {
    for (const id of proof.sourceEvidenceIds ?? []) {
      if (!materials.has(id)) materials.set(id, proof);
    }
  }
  const report = round ? run.rounds?.[round - 1] : run;
  const labels = {
    pass: t('Passed', '通过'), fail: t('Failed', '未通过'),
    uncertain: t('Inconclusive', '未判定'), error: t('Check error', '核对出错'),
  };
  const version = round ? run.rounds?.[round - 1]?.candidate : run.selectedAttempt;
  function list(items: AcceptanceProof[]) {
    return <ul className="mt-1 grid min-w-0 gap-2 rounded-lg bg-inset p-3">
      {items.map(proof => {
        const number = proof.comparison;
        const row = number && report?.comparisons?.[number - 1];
        const target = number && caseId(number, round);
        const title = condition && conditionTitle(condition);
        const scope = row && evidenceScope(row, number, report?.coverage, condition, title);
        const candidate = report?.acceptance?.candidate ?? version;
        const submission = row && caseAnswer(candidate ? row.candidate : row.original, row.check.fileTask);
        const verdict = row && (candidate ? row.candidateVerdict : row.originalVerdict);
        const findings = verdict && proof.kind === 'comparison' && title
          ? verdict.findings?.filter(item => item.requirement === title) : undefined;
        const excluded = row && proof.kind === 'comparison' && invalidFor(row, title);
        const observation = proof.status === 'uncertain' && (proof.kind.startsWith('inspect_') || proof.kind === 'check_evidence');
        return <li key={proof.id} className="grid min-w-0 gap-1">
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
            <strong className="font-medium">{evidenceLabel(proof.kind, t)}</strong>
            <span className={proof.status === 'pass' ? 'text-ok' : proof.status === 'fail' ? 'text-bad' : 'text-muted'}>
              {observation ? t('Inspected by reviewer', '验收方已查阅') : labels[proof.status]}
            </span>
            {condition?.proofIds?.includes(proof.id) && <span className="text-muted">{t('Cited by reviewer', '验收时引用')}</span>}
            {!!row && !!target && <button type="button" aria-controls={target}
              className="text-accent-ink hover:underline" onClick={() => showCase(target)}>
              {scope === 'replay' ? t('Replay', '复测用例') : scope === 'public'
                ? t('Public trial', '公开试用') : scope === 'independent' ? t('Independent case', '独立用例') : t('Case', '用例')} {number}
            </button>}
          </div>
          {excluded ? <p className="text-warn">{t('Criterion withdrawn from scoring', '判据已撤回，不计分')}</p>
            : row && findings?.map((finding, i) => <div key={i} className="grid gap-1">
              <p className="whitespace-pre-wrap">
                <strong className="me-2">{t('This condition', '此条件')} · {labels[finding.status]}</strong>{finding.reason}
              </p>
              <FindingMeasurement item={finding} />
              <LineEvidence evidence={finding.evidence}
                answer={submission ? findingAnswer(finding, submission.output, submission.artifacts) : undefined}
                expected={findingExpected(finding, row.check.scoring, row.check.expected)} />
            </div>)}
          {row && verdict && !verdict.findings && !excluded && proof.kind === 'comparison' && <LineEvidence
            evidence={verdict.evidence}
            answer={(candidate ? row.candidate : row.original)?.output} expected={row.check.expected} />}
          {row && row.reassessment?.outcome === 'invalid' && proof.kind === 'comparison' ?
            <details className="text-muted">
              <summary>{t('Original case summary', '原始用例摘要')}</summary>
              <p className="whitespace-pre-wrap">{proof.summary}</p>
            </details> : <p className="whitespace-pre-wrap text-muted">{proof.summary}</p>}
          {proof.hasCheck && <CheckDetails run={run} round={round} proof={proof} />}
          {proof.sourceEvidenceIds?.map(id => {
            if (materials.get(id) !== proof) return null;
            const item = run.evidence?.find(e => e.id === id);
            const source = item?.sourceId && run.sources?.find(s => s.id === item.sourceId);
            if (!item || !source) return null;
            return <SourceRecord key={run.id + id} item={item} source={source} run={run} version={version} />;
          })}
        </li>;
      })}
    </ul>;
  }
  return <details className="text-xs">
    <summary className="text-accent-ink">{t('View evidence', '查看依据')} ({primary.length})</summary>
    {list(primary)}
    {other.length > 0 && <details className="mt-1">
      <summary className="cursor-pointer text-muted">{t('Other review records', '其他核对记录')} ({other.length})</summary>
      {list(other)}
    </details>}
  </details>;
}

export function ConditionStatus({ status, deferred }: { status: AcceptanceCondition['status']; deferred?: boolean }) {
  const { t } = useI18n();
  const label = {
    passed: t('Passed', '通过'), failed: t('Failed', '未通过'),
    missing: deferred ? t('Deferred', '暂缓核对') : t('Not checked', '未测'),
    unverified: t('Unverified', '未核实'),
    error: t('Check error', '核对出错'), clarify: t('Needs your input', '需要你确认'),
  }[status];
  return <span className={'text-xs font-medium ' +
    (status === 'passed' ? 'text-ok' : status === 'failed' ? 'text-bad' : 'text-warn')}>{label}</span>;
}

function ConditionChanges({ condition, run, round }: Pick<Props, 'run' | 'round'> & { condition: AcceptanceCondition }) {
  const { t } = useI18n();
  const changes = condition.comparison;
  if (!changes && !condition.contrasts?.length) return null;
  const report = round ? run.rounds?.[round - 1] : run;
  const labels = changeLabels(t);
  return <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-xs">
    {changes && (Object.keys(labels) as (keyof typeof labels)[]).map(key => !!changes[key]?.length && <div key={key}
      className="flex flex-wrap gap-x-2 gap-y-1">
      <strong className={key === 'regressed' ? 'text-bad' : key === 'unknown' ? 'text-warn' : 'font-medium'}>{labels[key]}</strong>
      {changes[key].map(number => report?.comparisons?.[number - 1] ?
        <button key={number} type="button" className="text-accent-ink hover:underline"
          aria-controls={caseId(number, round)} onClick={() => showCase(caseId(number, round))}>
          {t('Case ', '用例 ')}{number}
        </button> : <span key={number}>{t('Unavailable', '记录不可用')}</span>)}
    </div>)}
    {condition.contrasts?.map(({ comparison, status }) => <div key={comparison} className="flex w-full flex-wrap gap-x-2">
      <span>{t('Control', '反例检查')}</span>
      {report?.comparisons?.[comparison - 1] && <button type="button" className="text-accent-ink hover:underline"
        aria-controls={caseId(comparison, round)} onClick={() => showCase(caseId(comparison, round))}>
        {t('Case ', '用例 ')}{comparison}
      </button>}
      <span className={status === 'verified' ? 'text-ok' : 'text-warn'}>{{
        verified: t('Target criterion verified', '目标判项已单独验证'),
        joint: t('Joint check only', '只能联合验证'),
        indistinguishable: t('Correct and faulty behaviors look identical on this input', '该输入无法区分正确与错误行为'),
        unverified: t('Discriminating power unknown', '尚未验证能否识别此错误'),
      }[status]}</span>
    </div>)}
  </div>;
}

export function CustomizationAcceptance({ run, space, round, standalone }: Props) {
  const { t } = useI18n();
  const [attentionOnly, setAttentionOnly] = useState(false);
  // Keep all free-form evidence out of the DOM until revision is over,
  // including evidence from previous rounds and collapsed sections.
  const results = reviewComplete(run.stage) && space.status === 'completed' ? groupEvidence(space) : undefined;
  const attention = (condition: AcceptanceCondition) => condition.status !== 'passed' || !!condition.comparison?.regressed.length ||
    !!condition.contrasts?.some(item => item.status !== 'verified');
  const mixed = results && space.conditions.some(attention) && space.conditions.some(item => !attention(item));
  const progress = space.progress;
  const kind = {
    behavior: t('Behavior', '实际表现'), artifact: t('Deliverable', '交付文件'),
    source: t('Source', '引用来源'), execution: t('Task execution', '答题执行记录'),
    research: t('Source access during customization', '定制时查阅或下载资料'),
  };
  return <details id={round ? undefined : 'customization-acceptance'} data-acceptance={space.status} open={standalone}
    className="customization-goal-details min-w-0 text-sm">
    <summary className="text-accent-ink">
      {t('Acceptance review', '需求验收')}
      {!round && (space.status === 'running' || space.status === 'completed') && <span className="ms-2 text-xs text-muted">
        {space.candidate ? t(`Revision ${space.candidate}`, `第 ${space.candidate} 版`) : t('Baseline', '起始版')}
      </span>}
      {results && space.conditions.length ? <>
        <span className="ms-3 text-xs text-muted">
          {t('Requirements', '要求')} {results.requirements.size}
          <span className="ms-3">{t('Conditions passed', '已通过条件')} {results.passed}/{space.conditions.length}</span>
        </span>
        {!!results.failed && <span className="ms-3 text-xs text-bad">{t('Failed', '未通过')} {results.failed}</span>}
        {!!results.unresolved && <span className="ms-3 text-xs text-warn">{t('Unresolved', '待确认')} {results.unresolved}</span>}
      </> : <span className="ms-3 text-xs text-muted">{phaseLabel(space.status, t)}</span>}
      {!results && progress?.reviewed != null && progress.conditions > 0 &&
        <span className="ms-3 inline-block text-xs text-muted tabular-nums">
          {t('Conditions reviewed', '已提交验收意见')} {progress.reviewed}/{progress.conditions}
        </span>}
    </summary>
    <div className="mt-2 grid min-w-0 gap-2 text-ink">
      {space.status === 'waiting' && run.stage === 'waiting' && space.question && space.question !== run.question &&
        <p className="whitespace-pre-wrap text-warn">{space.question}</p>}
      {round != null && <AcceptancePlan run={run} space={space} round={round} />}
      <ProgressCounts space={space} />
      {!results ? <>
        <p className="text-xs text-muted">{t('Validation inputs and evidence stay private until the run is complete.',
          '运行完成后可查看验收用例和核对依据。')}</p>
      </> : <>
        {space.basis && <details className="customization-goal-details text-xs">
          <summary className="text-accent-ink">{space.basis.purpose === 'final'
            ? t('Final review · no feedback during selection', '终审 · 选版期间不反馈')
            : t('Diagnostic review · feedback permitted', '诊断验收 · 允许反馈')}</summary>
          <dl className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
            {(['conditions', 'objectives', 'tradeoffs'] as const).map(key => !!space.basis?.[key].length &&
              <div className="contents" key={key}>
                <dt className="text-muted">{{ conditions: t('Conditions', '条件'), objectives: t('Objectives', '目标'),
                  tradeoffs: t('Trade-offs', '取舍') }[key]}</dt>
                <dd className="whitespace-pre-wrap">{space.basis[key].join('\n')}</dd>
              </div>)}
          </dl>
        </details>}
        {space.summary && space.summary !== run.conclusion && <p className="whitespace-pre-wrap">{space.summary}</p>}
        <CaseDesign run={run} space={space} round={round} />
        {space.deferred && space.deferred.length > 0 && <p className="text-muted">{t(
          `Returned for revision after a confirmed failure. Conditions left to check: ${space.deferred.length}.`,
          `已确认问题并交回修改。本版还有 ${space.deferred.length} 项尚未核对。`,
        )}</p>}
        {!space.conditions.length && <p className="text-warn">{t('No conditions recorded.', '尚未记录验收条件。')}</p>}
        {mixed && <label className="flex w-fit cursor-pointer items-center gap-2 text-xs">
          <input type="checkbox" checked={attentionOnly} onChange={event => setAttentionOnly(event.currentTarget.checked)} />
          {t('Show only failures or evidence gaps', '只看未通过或证据不足的条件')}
        </label>}
        {[...results.requirements].map(([key, group]) => {
          const checks = mixed && attentionOnly ? group.filter(item => attention(item.condition)) : group;
          if (!checks.length) return null;
          const { requirement } = checks[0].condition;
          return <section className="grid min-w-0 gap-2 border-t border-line py-2" key={key}>
            <RequirementSource item={checks[0].condition} />
            <h4 className="font-semibold whitespace-pre-wrap">{requirement}</h4>
            <ul className="grid min-w-0 gap-3">
              {checks.map(({ condition, proofs }) => <li className="grid min-w-0 gap-1 border-s-2 border-line ps-3"
                key={condition.id} data-condition={condition.status}>
                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                  <ConditionStatus status={condition.status} deferred={space.deferred?.includes(condition.id)} />
                  <span className="text-xs text-muted">{condition.id}</span>
                  {condition.description !== requirement && <span className="min-w-0 flex-[1_1_18rem] whitespace-pre-wrap">
                    {condition.description}
                  </span>}
                </div>
                <p className="whitespace-pre-wrap text-muted">
                  <span className="me-2 text-xs">{condition.kind ? kind[condition.kind] : t('Method', '核对方式')}</span>{condition.method}
                </p>
                {condition.reason && <p className="whitespace-pre-wrap">{condition.reason}</p>}
                <ConditionChanges condition={condition} run={run} round={round} />
                {condition.stopReason && <p className="whitespace-pre-wrap text-muted">
                  <span className="me-2 text-xs">{t('Why testing stopped', '停止补测原因')}</span>{condition.stopReason}
                </p>}
                {condition.kind === 'research' && !proofs.some(proof => proof.authorActivity) &&
                  <p className="text-xs text-warn">{t(
                    'The linked evidence does not confirm that the main agent accessed the source during customization.',
                    '现有依据未能确认主 Agent 在定制时查阅过相关资料。',
                  )}</p>}
                <Evidence proofs={proofs} condition={condition} run={run} round={round} />
              </li>)}
            </ul>
          </section>;
        })}
        {!!results.other.length && <section className="grid gap-1 border-t border-line pt-2">
          <h4 className="font-medium">{t('Other checks', '其他核对记录')}</h4>
          <Evidence proofs={results.other} run={run} round={round} />
        </section>}
      </>}
    </div>
  </details>;
}
