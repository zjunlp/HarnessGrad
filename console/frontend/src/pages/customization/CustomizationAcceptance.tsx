import { useState } from 'react';
import { useI18n } from '../../core/preferences';
import type { Run, ResearchEvidence, Source } from '../../../../../customization/contract';
import type { AcceptanceCondition, AcceptanceProof, AcceptanceSpace, ContrastStatus, FileChange } from '../../../../../customization/src/acceptance-contract';
import { conditionTitle } from '../../../../../customization/src/acceptance-contract';
import { invalidFor } from '../../../../../customization/src/assessment-score';
import { findingAnswer, findingExpected, LineEvidence } from './EvaluationDetails';
import { caseAnswer } from './caseDiff';
import { FindingMeasurement } from './ScoringDetails';
import { RequirementSource } from './RequirementSource';
import { SavedPassage, SourceLink } from './CustomizationFindings';
import { assessedConditions, conditionCounts, evidenceScope, groupDecision, groupEvidence, missingGroups, needsReview } from './acceptanceView';
import { ConditionProgress } from './ConditionProgress';
import { caseId, reviewComplete, showCase, unsealedCase } from './caseLinks';
import { AcceptancePlan } from './CasePlans';
import { changeLabels, selectionLabels } from './RunAssessment';
import { ClaimLinks, GraderSummary } from './EvidenceReport';
import { FieldReview } from './FieldReview';

type Props = { run: Run; space: AcceptanceSpace; round?: number; standalone?: boolean };
type Translate = ReturnType<typeof useI18n>['t'];

function evidenceLabel(kind: string, t: Translate) {
  const labels: Record<string, string> = {
    comparison: t('Case result', '用例结果'),
    inspect_component: t('Component inspection', '组件核对'),
    check_evidence: t('Independent source', '独立核对资料'),
    inspect_citation: t('Source check', '引用核对'),
    inspect_records: t('Task execution record', '答题执行记录'),
    inspect_research: t('Source access by the main agent', '主 Agent 的资料访问记录'),
    recompute_records: t('Offline calculation', '离线复算'),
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

function ProgressCounts({ space, compact = false, field }: { space: AcceptanceSpace; compact?: boolean; field?: boolean }) {
  const { t } = useI18n();
  const progress: NonNullable<AcceptanceSpace['progress']> = space.progress ?? {
    conditions: space.conditions.length, cases: space.cases.length, proofs: space.proofs.length,
  };
  return <div className="flex min-w-0 flex-wrap items-baseline gap-x-4 gap-y-1 text-xs text-muted tabular-nums">
    {compact && <strong className="font-medium text-ink">{t('Acceptance', '需求验收')} / {phaseLabel(space.status, t)}</strong>}
    {(!field || progress.conditions > 0) && (compact && progress.reviewed != null && progress.conditions > 0
      ? <span>{t('Conditions reviewed', '已提交验收意见')} {progress.reviewed}/{progress.conditions}</span>
      : <span>{t('Conditions', '核对条件')} {progress.conditions}</span>)}
    {!compact && <span>{t('Cases created', '已创建用例')} {progress.cases}</span>}
    {progress.reviewedCases != null && <span>{t('Case review passed', '验题通过')} {progress.reviewedCases}</span>}
    {!!progress.pendingReviews && <span className="text-warn">
      {t('Reserved cases awaiting review', '预留用例待完成验题')} {progress.pendingReviews}
    </span>}
    {progress.rejectedDrafts != null && (!compact || progress.rejectedDrafts > 0) &&
      <span>{t('Revised drafts', '修订题稿')} {progress.rejectedDrafts}</span>}
    {progress.answers ? <span>
      {t('First answers received in acceptance', '验收用例首答')} · {t('Baseline', '起始版')} {progress.answers.original}
      {space.candidate > 0 && t(' · Revision ' + space.candidate + ' received ' + progress.answers.candidate,
        ' · 候选第 ' + space.candidate + ' 版 ' + progress.answers.candidate)}
    </span> : progress.executedCases != null && <span>{t('Answers received', '已收到答卷')} {progress.executedCases}
      {progress.executedCases > 0 && (space.candidate ? t(' · Revision ' + space.candidate, ' · 候选第 ' + space.candidate + ' 版')
        : t(' · Baseline', ' · 起始版'))}</span>}
    {!!space.casePlan?.progress?.observedRepeats && <span>
      {t('Same-input repeats', '同题复答')} {space.casePlan.progress.observedRepeats}
    </span>}
    {progress.gradedCases != null && <span>{t('Cases graded', '已判定用例')} {progress.gradedCases}</span>}
    {!compact && (!field || !!progress.proofs) && <span>{t('Evidence records', '依据记录')} {progress.proofs}</span>}
    {progress.lastKind && <span>{t('Latest check', '最近核对')} / {evidenceLabel(progress.lastKind, t)}</span>}
  </div>;
}

export function AcceptanceProgress({ run }: { run: Run }) {
  if (!run.acceptance || reviewComplete(run.stage)) return null;
  return <ProgressCounts space={run.acceptance} compact field={run.fieldReview} />;
}

function CaseDesign({ run, space, round }: Props) {
  const { t } = useI18n();
  if (!space.cases.length) return null;
  const rows = round ? run.rounds?.[round - 1]?.comparisons : run.comparisons;
  const stages = { input: t('Input', '输入'), answer: t('Expected answer', '预期'), review: t('Case check', '核对') };
  return <details className="min-w-0 text-xs">
    <summary className="text-accent-ink">{t('Case records', '验收用例记录')} ({space.cases.length})</summary>
    <ol className="mt-2 grid min-w-0 gap-3 rounded-lg bg-inset p-3">
      {space.cases.map(item => {
        const target = item.comparison && unsealedCase(rows, item.comparison) && caseId(item.comparison, round);
        const result = item.comparison && space.proofs.find(p => p.kind === 'comparison' && p.comparison === item.comparison);
        return <li key={item.id} className="grid min-w-0 gap-1">
          <div className="flex flex-wrap items-baseline gap-x-2">
            <strong className="font-medium">{!run.fieldReview && item.id + ' / '}{item.purpose}</strong>
            {target ? <button type="button" aria-controls={target} className="text-accent-ink hover:underline"
              onClick={() => showCase(target)}>{t('Case', '用例')} {item.comparison}</button>
              : <span className="text-muted">{t('No linked case', '未关联执行用例')}</span>}
          </div>
          {(!run.fieldReview || !!item.conditionIds.length) && <p className="text-muted">{t('Planned conditions', '计划核对')} {item.conditionIds.join(', ')}
            {result && <span className="ms-3">{t('Confirmed coverage', '验题确认覆盖')} {result.conditionIds.join(', ') || '—'}</span>}
          </p>}
          {item.rejections?.map(({ stage, reason }, i) => <p key={i} className="whitespace-pre-wrap">
            <span className="me-2 text-muted">{t('Revision note', '修订记录')} {i + 1} / {stages[stage]}</span>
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
  const claim = !round && condition ? run.evidenceReport?.claims.find(c => c.conditionId === condition.id) : undefined;
  const cited = proofs.filter(proof => (claim?.proofIds ?? condition?.proofIds)?.includes(proof.id));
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
        const row = unsealedCase(report?.comparisons, number);
        const target = number && caseId(number, round);
        const title = condition && conditionTitle(condition);
        const scope = row && number && evidenceScope(row, number, report?.coverage, condition, title);
        const independent = claim && number ? claim.independent.includes(number) : scope === 'independent';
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
                ? t('Public trial', '公开试用') : independent && condition?.verification !== 'fixed'
                ? t('Independent case', '独立用例') : t('Case', '用例')} {number}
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

export function ConditionStatus({ condition, space }: { condition: AcceptanceCondition; space?: AcceptanceSpace }) {
  const { t } = useI18n();
  const { id, status } = condition;
  const evidence = status === 'missing' && (condition.proofIds?.length || space?.proofs.some(p => p.conditionIds.includes(id)));
  const label = {
    passed: t('Passed', '通过'), failed: t('Failed', '未通过'),
    missing: space?.deferred?.includes(id) ? t('Deferred', '暂缓核对')
      : evidence ? t('No verdict', '尚无结论') : t('Not checked', '未测'),
    unverified: t('Unverified', '未核实'),
    not_applicable: t('Not applicable', '不适用'),
    error: t('Check error', '核对出错'), clarify: t('Needs your input', '需要你确认'),
  }[status];
  return <span className={'text-xs font-medium ' +
    (status === 'passed' ? 'text-ok' : status === 'failed' ? 'text-bad' :
      status === 'not_applicable' ? 'text-muted' : 'text-warn')}>{label}</span>;
}

// These are probes of the grader, not extra user requirements or failed answers.
export function RiskSummary({ space, open }: { space: AcceptanceSpace; open?: () => void }) {
  const { t } = useI18n();
  const risks = space.risks;
  if (!risks?.length) return null;
  const unassessed = risks.filter(item => item.hypothesisStatus === 'unassessed').length;
  const unsupported = risks.filter(item => item.hypothesisStatus === 'unsupported').length;
  const gaps = risks.filter(item => item.open).length;
  const title = t('Reviewer risk hypotheses', '验收 Agent 自拟风险') + ' ' + risks.length;
  return <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1 text-xs text-muted tabular-nums">
    {open ? <button type="button" className="text-start text-accent-ink hover:underline" onClick={open}>{title} ↗</button>
      : <span>{title}</span>}
    {!!gaps && <span>{t('Incomplete controls', '反例检查未完成')} {gaps}</span>}
    {!!unassessed && <span>{t('Control relevance unassessed', '反例是否对应假设待核实')} {unassessed}</span>}
    {!!unsupported && <span className="text-warn">{t('Hypothesis unsupported by controls', '反例不足以支持假设')} {unsupported}</span>}
  </div>;
}

function ConditionChecks({ condition, proofs, space, run, round }: Props & { condition: AcceptanceCondition; proofs: AcceptanceProof[] }) {
  const { t } = useI18n();
  const changes = condition.comparison;
  const report = round ? run.rounds?.[round - 1] : run;
  const claim = !round && run.evidenceReport?.claims.find(c => c.conditionId === condition.id);
  const cases = new Set<number>(claim ? claim.independent : []);
  let sourceChecked = false;
  if (!claim) for (const proof of proofs) {
    const number = proof.comparison;
    const row = unsealedCase(report?.comparisons, number);
    if (!number || !row || !proof.conditionIds.includes(condition.id)) continue;
    if (condition.verification === 'scenario' && row.review?.independentCoverage) sourceChecked = true;
    if (evidenceScope(row, number, report?.coverage, condition, conditionTitle(condition)) === 'independent') cases.add(number);
  }
  const detailed = space.casePlan?.progress?.items?.some(item => item.conditions?.some(c => c.id === condition.id));
  const missing = missingGroups(space, condition).filter(id =>
    !space.casePlan?.progress?.items?.find(item => item.id === id)?.conditions?.some(c => c.id === condition.id));
  const missingNames = missing.map(id => space.casePlan?.obligations &&
    space.casePlan.items.find(item => item.id === id)?.capability || id);
  const readings = space.casePlan?.progress?.readings ?? [];
  const measured = readings.filter(item => item.measuredFor.includes(condition.id)).length;
  const issues = readings.filter(item => item.failedFor.includes(condition.id) || item.unresolvedFor.includes(condition.id));
  const risks = space.risks?.filter(item => item.conditionId === condition.id) ?? [];
  // A separate exploratory control can have the very same outcome on the
  // same case. Collapse only observations linked to this registered risk.
  const controls = condition.contrasts?.filter(item => !risks.some(risk => risk.id === item.riskId && risk.checks?.some(check =>
    check.source === 'review' && check.comparison === item.comparison && check.status === item.status)));
  const labels = changeLabels(t);
  const statusLabel: Record<ContrastStatus, string> = {
    verified: t('Target check rejected the control', '目标判项检出了反例'),
    joint: t('Joint check rejected the control', '联合检查检出了反例'),
    indistinguishable: t('Controls produced the same result', '正反样例的检查结果相同'),
    unverified: t('Discriminating power unknown', '尚未验证能否识别此错误'),
    not_applicable: t('Not applicable', '不适用'),
  };
  const changeLabel: Record<FileChange['kind'], string> = {
    missing: t('Missing file', '漏交文件'), empty: t('Zero-byte file', '零字节文件'),
    content: t('Changed content', '更改内容'), equivalent: t('Equivalent content', '内容等价'),
    added: t('Added file', '新增文件'),
  };
  const relevance = {
    supported: t('Control matches the hypothesis', '反例与假设相符'),
    unsupported: t('Control does not establish the hypothesis', '反例不足以支持假设'),
    unassessed: t('Control relevance unassessed', '反例是否对应假设待核实'),
  };
  const link = (number: number) => unsealedCase(report?.comparisons, number) ?
    <button key={number} type="button" className="text-accent-ink hover:underline"
      aria-controls={caseId(number, round)} onClick={() => showCase(caseId(number, round))}>
      {t('Case ', '用例 ')}{number}
    </button> : <span key={number}>{t('Unavailable', '记录不可用')}</span>;
  return <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-xs empty:hidden">
    {detailed && <ConditionProgress plan={space.casePlan!} condition={condition} comparisons={report?.comparisons} round={round} />}
    {!detailed && (sourceChecked || !!cases.size) && <span className="text-muted">
      {condition.verification === 'fixed' ? t('Deliveries checked', '已核对的交付') : t('Independent inputs', '独立来源的输入')} {cases.size}
    </span>}
    {!detailed && !!measured && <span className="text-muted">{t('Graded repeats', '已评分复答')} {measured}</span>}
    {issues.map(({ comparison, repeat, failedFor }) => <div key={comparison + '/' + repeat} className="flex flex-wrap gap-x-2">
      {link(comparison)}
      <span>{t('Repeat ', '复答 ')}{repeat}</span>
      {failedFor.includes(condition.id) ? <strong className="text-bad">{t('Failed', '未通过')}</strong>
        : <span className="text-warn">{t('Unverified', '未核实')}</span>}
    </div>)}
    {!!missing.length && <span className="text-warn">{t('Plan gaps', '计划证据缺口')} {missingNames.join(t(', ', '、'))}</span>}
    {changes && (Object.keys(labels) as (keyof typeof labels)[]).map(key => !!changes[key]?.length && <div key={key}
      className="flex flex-wrap gap-x-2 gap-y-1">
      <strong className={key === 'regressed' ? 'text-bad' : key === 'unknown' ? 'text-warn' : 'font-medium'}>{labels[key]}</strong>
      {changes[key].map(link)}
    </div>)}
    {(!!risks.length || !!controls?.length) && <details className="w-full">
      <summary className="text-accent-ink">{t('Checks on the grader', '评分器的识别能力')}</summary>
      <div className="mt-2 grid gap-2">
        {risks.map(risk => <details key={risk.id} className="w-full" data-hypothesis={risk.hypothesisStatus}>
          <summary className="text-accent-ink">
            {t('Reviewer control', '验收方反例检查')} {risk.id}
            {risk.status && <span className="ms-2 text-muted">{statusLabel[risk.status]}</span>}
            {risk.hypothesisStatus && <span className={risk.hypothesisStatus === 'unsupported' ? 'ms-2 text-warn' : 'ms-2 text-muted'}>
              {relevance[risk.hypothesisStatus]}</span>}
            {risk.open && <span className="ms-2 text-muted">{t('Control incomplete', '反例检查未完成')}</span>}
          </summary>
          <div className="mt-1 grid gap-1 rounded-lg bg-inset p-2">
            {risk.hypothesis && <p className="whitespace-pre-wrap">{risk.hypothesis}</p>}
            <div className="flex flex-wrap gap-x-3 gap-y-1 text-muted">
              <span>{risk.purpose === 'required' ? t('Reviewer priority', '验收方重点检查') : t('Exploratory', '探索')}</span>
              <span>{risk.scope === 'isolated' ? t('Isolation required', '须单独验证') : t('Joint check allowed', '可联合验证')}</span>
              {risk.change && <span>{t('Planned change', '计划检验')} {changeLabel[risk.change]}</span>}
            </div>
            {risk.coverage === 'witness' && <p className="text-muted">
              {risk.planIds?.length ? <>
                {t('Check in each group', '逐组核对')}{' '}
                {risk.planIds.map(id => space.casePlan?.items.find(item => item.id === id)?.capability || id).join(t(', ', '、'))}
              </> : t('One qualifying input is sufficient', '至少需要一组符合要求的对照样例')}
            </p>}
            {risk.checks?.map(({ comparison, status, source, changes, supportsHypothesis }, index) =>
              <div key={index} className="flex flex-wrap gap-x-2">
                {link(comparison)}
                <span className="text-muted">{source === 'diagnostic' ? t('Diagnostic', '诊断') :
                  source === 'blind' ? t('Supplemental check', '补充核验') : t('Case check', '用例核对')}</span>
                {changes?.map(({ path, kind }) => <span key={path}>{changeLabel[kind]} <code>{path}</code></span>)}
                <span>{statusLabel[status]}</span>
                {supportsHypothesis != null && <span className="text-muted">
                  {supportsHypothesis ? relevance.supported : relevance.unsupported}</span>}
              </div>)}
          </div>
        </details>)}
        {controls?.map(({ comparison, status, riskId, exploratory }, index) => <div key={index} className="flex w-full flex-wrap gap-x-2">
          <span>{exploratory ? t('Exploratory control', '探索性反例检查') : t('Control', '反例检查')} {riskId}</span>
          {link(comparison)}
          <span className={status === 'verified' ? 'text-ok' : 'text-muted'}>{statusLabel[status]}</span>
        </div>)}
      </div>
    </details>}
  </div>;
}

function Proposal({ run, space, round }: Props) {
  const { t } = useI18n();
  const proposal = space.proposal;
  if (!proposal) return null;
  const superseded = round != null || run.assessment?.recommendation === 'stale' ||
    (run.decision && proposal.selection !== run.decision);
  const body = <section className="grid min-w-0 gap-1">
    <h4 className="font-medium">
      <span className="me-2 text-xs text-muted">{t('Acceptance agent proposal', '验收 Agent 建议')}</span>
      {selectionLabels(t, run)[proposal.selection]}
    </h4>
    <p className="whitespace-pre-wrap">{proposal.reason}</p>
    {proposal.tradeoff && proposal.tradeoff !== proposal.reason && <p className="whitespace-pre-wrap">
      <span className="me-2 text-xs text-muted">{t('Trade-off', '需要权衡')}</span>{proposal.tradeoff}
    </p>}
    <Evidence proofs={space.proofs.filter(proof => proposal.proofIds.includes(proof.id))} run={run} round={round} />
  </section>;
  return superseded ? <details>
    <summary className="text-muted">{t('Earlier proposal (no longer current)', '历史建议（当前不生效）')}</summary>
    {body}
  </details> : body;
}

function ReviewOpinion({ condition, space }: { condition: AcceptanceCondition; space: AcceptanceSpace }) {
  const { t } = useI18n();
  const opinion = space.conditions.find(c => c.id === condition.id);
  return opinion && opinion.status !== condition.status ? <details className="text-xs text-muted">
    <summary>{t('Reviewer’s earlier opinion', '验收 Agent 的原始意见')} <ConditionStatus condition={opinion} space={space} /></summary>
    <p className="mt-1 whitespace-pre-wrap">{opinion.reason}</p>
  </details> : condition.reason && <p className="whitespace-pre-wrap">{condition.reason}</p>;
}

export function CustomizationAcceptance({ run, space, round, standalone }: Props) {
  const { t } = useI18n();
  const [attentionOnly, setAttentionOnly] = useState(false);
  // Keep all free-form evidence out of the DOM until revision is over,
  // including evidence from previous rounds and collapsed sections.
  const released = reviewComplete(run.stage, run.acceptance) && space.status === 'completed';
  if (run.fieldReview) return <section id={round ? undefined : 'customization-acceptance'} data-acceptance={space.status}
    className="grid min-w-0 gap-3 text-sm">
    {released && <FieldReview run={run} round={round} />}
    {!released && space.status === 'waiting' && run.stage === 'waiting' && space.question && space.question !== run.question &&
      <p className="whitespace-pre-wrap text-warn">{space.question}</p>}
    {released && space.field?.report ? <details className="customization-goal-details text-xs">
      <summary className="text-accent-ink">{t('Review activity', '试用过程统计')}</summary>
      <ProgressCounts space={space} field />
    </details> : <ProgressCounts space={space} compact field />}
    {released && <CaseDesign run={run} space={space} round={round} />}
  </section>;
  const conditions = assessedConditions(space.conditions, released && !round ? run.evidenceReport : undefined);
  const results = released ? groupEvidence({ conditions, proofs: space.proofs }) : undefined;
  const coverage = results ? (round ? run.rounds?.[round - 1]?.coverage : run.coverage) : undefined;
  const groups = coverage?.length ? conditionCounts(coverage) : undefined;
  const preferences = results && space.considerations?.filter(item => item.scope === 'preference');
  const mixed = results && conditions.some(needsReview) && conditions.some(item => !needsReview(item));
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
          {groups?.applicable && coverage?.length === results.requirements.size
            ? <>{t('Requirement groups passed', '要求组通过')} {groups.passed}/{groups.applicable}</>
            : <>{t('Requirements', '要求')} {results.requirements.size}</>}
          {!!results.applicable && <span className="ms-3">
            {t('Conditions passed', '已通过条件')} {results.passed}/{results.applicable}
          </span>}
          {!!results.excluded && <span className="ms-3">{t('Not applicable', '不适用')} {results.excluded}</span>}
        </span>
        {!!results.failed && <span className="ms-3 text-xs text-bad">{t('Failed', '未通过')} {results.failed}</span>}
        {!!results.unresolved && <span className="ms-3 text-xs text-warn">{t('Unresolved', '未核实')} {results.unresolved}</span>}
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
      {!results ? <>
        <ProgressCounts space={space} />
        <p className="text-xs text-muted">{t('Delivery-review inputs and evidence appear once this review completes.',
          '本次独立复核完成后展示全部用例与核对依据。')}</p>
      </> : <>
        <details className="customization-goal-details text-xs">
          <summary className="text-accent-ink">{t('Review activity', '验收过程统计')}</summary>
          <ProgressCounts space={space} />
          <RiskSummary space={space} />
        </details>
        {!round && run.evidenceReport && <GraderSummary controls={run.evidenceReport.controls} />}
        {space.basis && <details className="customization-goal-details text-xs">
          <summary className="text-accent-ink">{space.basis.purpose === 'final'
            ? t('Delivery review · independent context', '交付版独立复核 · 独立上下文')
            : t('Development review · direct collaboration', '研发核查 · 可直接交流')}</summary>
          <dl className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
            {(['conditions', 'objectives', 'tradeoffs'] as const).map(key => !!space.basis?.[key].length &&
              <div className="contents" key={key}>
                <dt className="text-muted">{{ conditions: t('Conditions', '条件'), objectives: t('Objectives', '目标'),
                  tradeoffs: t('Trade-offs', '取舍') }[key]}</dt>
                <dd className="whitespace-pre-wrap">{space.basis[key].join('\n')}</dd>
              </div>)}
          </dl>
        </details>}
        <Proposal run={run} space={space} round={round} />
        {!!preferences?.length && <details className="customization-goal-details text-sm">
          <summary className="text-accent-ink">{t('Preferences (optional)', '用户偏好（非必需条件）')} {preferences.length}</summary>
          <ul className="mt-2 grid gap-2">
            {preferences.map((item, i) => <li key={i} className="grid gap-1 border-s-2 border-line ps-3">
              <RequirementSource item={item} />
              <p className="whitespace-pre-wrap">{item.requirement}</p>
              {item.description !== item.requirement && <p className="whitespace-pre-wrap text-muted">{item.description}</p>}
            </li>)}
          </ul>
        </details>}
        {space.summary && space.summary !== run.conclusion && space.summary !== space.proposal?.reason &&
          <p className="whitespace-pre-wrap">{space.summary}</p>}
        <CaseDesign run={run} space={space} round={round} />
        {space.deferred && space.deferred.length > 0 && <p className="text-muted">{t(
          `Review stopped after a confirmed issue. Conditions left to check: ${space.deferred.length}.`,
          `发现明确问题后停止继续核对。本版还有 ${space.deferred.length} 项尚未核对。`,
        )}</p>}
        {!space.conditions.length && <p className="text-warn">{t('No conditions recorded.', '尚未记录验收条件。')}</p>}
        {mixed && <label className="flex w-fit cursor-pointer items-center gap-2 text-xs">
          <input type="checkbox" checked={attentionOnly} onChange={event => setAttentionOnly(event.currentTarget.checked)} />
          {t('Only failed, unresolved or regressed conditions', '只看未通过、待核实或退步的条件')}
        </label>}
        {[...results.requirements].map(([key, group]) => {
          const checks = mixed && attentionOnly ? group.filter(item => needsReview(item.condition)) : group;
          if (!checks.length) return null;
          const { requirement } = checks[0].condition;
          const decision = groupDecision(coverage, checks[0].condition);
          return <section className="grid min-w-0 gap-2 border-t border-line py-2" key={key}>
            <details className="customization-goal-details text-xs text-muted">
              <summary><span className="me-3">{t('Original requirement', '需求原文')}</span>
                {decision && <span className={'text-xs font-medium ' + (decision === 'failed' ? 'text-bad'
                  : decision === 'passed' ? 'text-ok' : decision === 'not_applicable' ? 'text-muted' : 'text-warn')}>
                  {{ passed: t('Group met', '本组通过'), failed: t('Group not met', '本组未通过'),
                    missing: t('Group not tested', '本组未测'), unverified: t('Group unverified', '本组待核实'),
                    not_applicable: t('Group not applicable', '本组不适用') }[decision]}
                </span>}
              </summary>
              <RequirementSource item={checks[0].condition} />
              <p className="mt-1 whitespace-pre-wrap">{requirement}</p>
            </details>
            <ul className="grid min-w-0 gap-1">
              {checks.map(({ condition, proofs }) => <li className="grid min-w-0 gap-1 border-s-2 border-line ps-3"
                key={condition.id} data-condition={condition.status}>
                <details className="hg-scenario" open={needsReview(condition)}>
                  <summary>
                    <span className="font-medium">{condition.description || requirement}</span>
                    <span className="text-xs text-muted">{condition.kind && kind[condition.kind]}</span>
                    <ConditionStatus condition={condition} space={space} />
                  </summary>
                  <div className="grid gap-2 py-1">
                    <ReviewOpinion condition={condition} space={space} />
                    {!round && <ClaimLinks run={run} condition={condition.id} />}
                    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                      <span className="text-xs text-muted">{t('Condition', '条件编号')} {condition.id}</span>
                      {space.basis?.improvementIds?.includes(condition.id) &&
                        <span className="text-xs text-muted">{t('Improvement required', '需优于起始版')}</span>}
                      {condition.verification && <span className="text-xs text-muted">{{
                        fixed: t('Required on each delivery', '每次交付均须核对'),
                        scenario: t('Independent scenario', '独立场景'),
                        stability: t('Stability across runs', '多次作答的稳定性'),
                      }[condition.verification]}</span>}
                      {condition.artifactScope && <span className="text-xs text-muted">{{
                        new: t('Only new or changed components', '仅核查新增或修改的组件'),
                        implementation: t('Full implementation', '核查完整实现'),
                        required: t('Deliverable required', '必须交付指定产物'),
                        delivered: t('Packaged components only', '仅核查实际交付的组件'),
                        internal: t('Harness internals or temporary runtime code', '底座内部或临时运行代码'),
                      }[condition.artifactScope]}</span>}
                    </div>
                    {condition.dailyRequest && <blockquote className="whitespace-pre-wrap text-xs text-muted">
                      <span className="me-2">{t('Everyday request', '日常请求')}</span>{condition.dailyRequest}
                    </blockquote>}
                    {!!condition.sameInputAs?.length && <p className="text-xs text-muted">
                      {t('Required on the same input as', '须在同一输入上同时核对')}
                      {' '}{condition.sameInputAs.map(id => {
                        const linked = space.conditions.find(c => c.id === id);
                        return linked?.description || linked?.requirement || id;
                      }).join(t(', ', '、'))}
                    </p>}
                    {condition.applicability && <blockquote className="whitespace-pre-wrap text-xs text-muted">
                      <span className="me-2">{t('Scope in the request', '适用范围原文')}</span>{condition.applicability}
                    </blockquote>}
                    <p className="whitespace-pre-wrap text-muted">
                      <span className="me-2 text-xs">{condition.kind ? kind[condition.kind] : t('Method', '核对方式')}</span>{condition.method}
                    </p>
                    <ConditionChecks condition={condition} proofs={proofs} space={space} run={run} round={round} />
                    {condition.stopReason && <p className="whitespace-pre-wrap text-muted">
                      <span className="me-2 text-xs">{t('Why testing stopped', '停止补测原因')}</span>{condition.stopReason}
                    </p>}
                    {condition.kind === 'research' && !proofs.some(proof => proof.authorActivity) &&
                      <p className="text-xs text-warn">{t(
                        'The linked evidence does not confirm that the main agent accessed the source during customization.',
                        '现有依据未能确认主 Agent 在定制时查阅过相关资料。',
                      )}</p>}
                    <Evidence proofs={proofs} condition={condition} run={run} round={round} />
                  </div>
                </details>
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
