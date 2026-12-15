import { useState } from 'react';
import { useI18n } from '../../core/preferences';
import type { Run, ResearchEvidence, Source } from '../../../../../customization/contract';
import type { AcceptanceCondition, AcceptanceProof, AcceptanceSpace } from '../../../../../customization/src/acceptance-contract';
import { SavedPassage, SourceLink } from './CustomizationFindings';
import { evidenceScope, groupEvidence } from './acceptanceView';
import { caseId, reviewComplete, showCase } from './caseLinks';

type Props = { run: Run; space: AcceptanceSpace; round?: number };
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

function Evidence({ proofs, run, round, condition }: Pick<Props, 'run' | 'round'> &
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
  const cases = round ? run.rounds?.[round - 1]?.comparisons : run.comparisons;
  const labels = {
    pass: t('Passed', '通过'), fail: t('Failed', '未通过'),
    uncertain: t('Inconclusive', '未判定'), error: t('Check error', '核对出错'),
  };
  const version = round ? run.rounds?.[round - 1]?.candidate : run.selectedAttempt;
  function list(items: AcceptanceProof[]) {
    return <ul className="mt-1 grid min-w-0 gap-2 rounded-lg bg-inset p-3">
      {items.map(proof => {
        const number = proof.comparison;
        const row = number && cases?.[number - 1];
        const target = number && caseId(number, round);
        const scope = row && evidenceScope(row, condition, !!(!round && number && run.coverage?.some(r =>
          r.requirement === condition?.requirement && r.independent.includes(number))));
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
          <p className="whitespace-pre-wrap text-muted">{proof.summary}</p>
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

function ConditionStatus({ status, deferred }: { status: AcceptanceCondition['status']; deferred?: boolean }) {
  const { t } = useI18n();
  const label = {
    passed: t('Passed', '通过'), failed: t('Failed', '未通过'),
    missing: deferred ? t('Deferred', '暂缓核对') : t('Not checked', '缺测'),
    unverified: t('Insufficient evidence', '依据不足'),
    error: t('Check error', '核对出错'), clarify: t('Needs your input', '需要你确认'),
  }[status];
  return <span className={'text-xs font-medium ' +
    (status === 'passed' ? 'text-ok' : status === 'failed' ? 'text-bad' : 'text-warn')}>{label}</span>;
}

export function CustomizationAcceptance({ run, space, round }: Props) {
  const { t } = useI18n();
  const [attentionOnly, setAttentionOnly] = useState(false);
  // Keep all free-form evidence out of the DOM until revision is over,
  // including evidence from previous rounds and collapsed sections.
  const results = reviewComplete(run.stage) && space.status === 'completed' ? groupEvidence(space) : undefined;
  const mixed = results && results.passed > 0 && results.passed < space.conditions.length;
  const progress: NonNullable<AcceptanceSpace['progress']> = space.progress ?? {
    conditions: space.conditions.length, cases: space.cases.length, proofs: space.proofs.length,
  };
  const phase = {
    preparing: t('Preparing checks', '正在准备核对'), prepared: t('Checks prepared', '已准备好核对任务'),
    running: t('Checking results', '正在核对结果'), completed: t('Review complete', '本轮核对结束'),
    waiting: t('Needs your input', '需要你确认'),
  }[space.status];
  const kind = {
    behavior: t('Behavior', '实际表现'), artifact: t('Deliverable', '交付文件'),
    source: t('Source', '引用来源'), execution: t('Task execution', '答题执行记录'),
    research: t('Source access during customization', '定制时查阅或下载资料'),
  };
  return <details id={round ? undefined : 'customization-acceptance'} data-acceptance={space.status}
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
      </> : <span className="ms-3 text-xs text-muted">{phase}</span>}
      {!results && progress.reviewed != null && progress.conditions > 0 &&
        <span className="ms-3 inline-block text-xs text-muted tabular-nums">
          {t('Conditions reviewed', '已提交验收意见')} {progress.reviewed}/{progress.conditions}
        </span>}
    </summary>
    <div className="mt-2 grid min-w-0 gap-2 text-ink">
      {space.status === 'waiting' && run.stage === 'waiting' && space.question && space.question !== run.question &&
        <p className="whitespace-pre-wrap text-warn">{space.question}</p>}
      {!results ? <>
        <p className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted tabular-nums">
          <span>{t('Conditions', '核对条件')} {progress.conditions}</span>
          <span>{t('Planned cases', '计划用例')} {progress.cases}</span>
          <span>{t('Evidence records', '依据记录')} {progress.proofs}</span>
        </p>
        <p className="text-xs text-muted">{t('Validation inputs and evidence stay private until the run is complete.',
          '运行完成后可查看验收用例和核对依据。')}</p>
      </> : <>
        {space.summary && space.summary !== run.conclusion && <p className="whitespace-pre-wrap">{space.summary}</p>}
        {space.deferred && space.deferred.length > 0 && <p className="text-muted">{t(
          `Returned for revision after a confirmed failure. Conditions left to check: ${space.deferred.length}.`,
          `已确认问题并交回修改。本版还有 ${space.deferred.length} 项尚未核对。`,
        )}</p>}
        {!space.conditions.length && <p className="text-warn">{t('No conditions recorded.', '尚未记录验收条件。')}</p>}
        {mixed && <label className="flex w-fit cursor-pointer items-center gap-2 text-xs">
          <input type="checkbox" checked={attentionOnly} onChange={event => setAttentionOnly(event.currentTarget.checked)} />
          {t('Show only failed or unresolved conditions', '只看未通过或待确认的条件')}
        </label>}
        {[...results.requirements].map(([requirement, group]) => {
          const checks = mixed && attentionOnly ? group.filter(item => item.condition.status !== 'passed') : group;
          if (!checks.length) return null;
          return <section className="grid min-w-0 gap-2 border-t border-line py-2" key={requirement}>
            <h4 className="font-semibold whitespace-pre-wrap">{requirement}</h4>
            <ul className="grid min-w-0 gap-3">
              {checks.map(({ condition, proofs }) => <li className="grid min-w-0 gap-1 border-s-2 border-line ps-3"
                key={condition.id} data-condition={condition.status}>
                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                  <ConditionStatus status={condition.status} deferred={space.deferred?.includes(condition.id)} />
                  {condition.description !== requirement && <span className="min-w-0 flex-[1_1_18rem] whitespace-pre-wrap">
                    {condition.description}
                  </span>}
                </div>
                <p className="whitespace-pre-wrap text-muted">
                  <span className="me-2 text-xs">{condition.kind ? kind[condition.kind] : t('Method', '核对方式')}</span>{condition.method}
                </p>
                {condition.reason && <p className="whitespace-pre-wrap">{condition.reason}</p>}
                {condition.kind === 'research' && !proofs.some(proof => proof.kind === 'inspect_research') &&
                  <p className="text-xs text-warn">{t(
                    'This condition has no record of the main agent reading or downloading the source during customization.',
                    '此项未关联主 Agent 在定制时阅读或下载资料的记录。',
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
