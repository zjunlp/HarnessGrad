import type { FieldLink, FieldReport } from '../../../../../customization/src/field/types';
import { useI18n } from '../../core/preferences';

type Address = Pick<FieldLink, 'comparison' | 'side' | 'repeat'>;
type Initial = NonNullable<FieldReport['initialChecks']>[number];
type Observation = NonNullable<FieldReport['observations']>[number];
type Reference = NonNullable<FieldReport['coverage']['referenceReviews']>[number];
type Dispute = NonNullable<FieldReport['disputes']>[number];
export type AnswerCheck = Address & {
  observation?: Observation;
  initialCheck?: Initial;
  references: Reference[];
  disputes: number;
  supplements: number;
  disputeItems?: Dispute[];
};

// A single review may cover the starting version, the candidate and several
// repeats. Keep the public coordinates separate even when receipts match.
export function answerChecks(report?: FieldReport) {
  const cases = new Map<number, AnswerCheck[]>();
  const answers = new Map<string, AnswerCheck>();
  const get = ({ comparison, side, repeat }: Address) => {
    const key = [comparison, side, repeat].join('/');
    const found = answers.get(key);
    if (found) return found;
    const entry: AnswerCheck = { comparison, side, repeat, references: [], disputes: 0, supplements: 0 };
    answers.set(key, entry);
    if (!cases.has(comparison)) cases.set(comparison, []);
    cases.get(comparison)!.push(entry);
    return entry;
  };
  for (const item of report?.observations ?? []) get(item).observation = item;
  for (const initial of report?.initialChecks ?? []) get(initial).initialCheck = initial;
  for (const reference of report?.coverage.referenceReviews ?? []) get(reference).references.push(reference);
  for (const item of report?.disputes ?? []) {
    const entry = get(item.link);
    if (item.ungraded) entry.supplements++;
    else entry.disputes++;
    (entry.disputeItems ??= []).push(item);
  }
  return cases;
}

function changed(item: Reference) {
  return item.outcome === 'corrected' && item.before !== item.after;
}

function disagreement({ initial, recorded }: Initial) {
  return initial !== 'uncertain' && (recorded === 'pass' || recorded === 'fail') && initial !== recorded;
}

function reviewChanges(checks: AnswerCheck[]) {
  const reviews = checks.flatMap(check => check.references);
  return {
    disputed: checks.reduce((sum, check) => sum + check.disputes, 0),
    supplements: checks.reduce((sum, check) => sum + check.supplements, 0),
    corrected: reviews.some(r => r.outcome === 'corrected'),
    changed: reviews.filter(changed).length,
    unresolved: reviews.filter(r => r.outcome === 'unresolved').length,
  };
}

export function hasReview(check: AnswerCheck) {
  // A supplement to an ungraded answer must not replace the case or repeat result.
  return !!(check.references.length || check.disputes);
}

export function hasNewReference(check: AnswerCheck) {
  return check.references.some(({ outcome }) => outcome !== 'confirmed');
}

export function CaseReviewLabel({ checks }: { checks: AnswerCheck[] }) {
  const { t } = useI18n();
  if (!checks.some(hasReview)) return null;
  const { disputed, changed, unresolved, corrected } = reviewChanges(checks);
  return <span className={disputed || unresolved ? 'text-warn' : undefined}>
    {disputed ? t('Grade disputed', '判分有异议') : unresolved ? t('Review inconclusive', '复核未决')
      : changed ? t('Grade changed', '判分有更正') : corrected ? t('Reference corrected', '判分依据已更正')
      : t('Reference confirmed', '判分依据已确认')}
  </span>;
}

export function EvidenceGuide({ files }: { files: boolean }) {
  const { t } = useI18n();
  return <div className="grid gap-1 text-xs text-muted">
    {files && <p>{t(
      'The delivery check covers the file list, reply rules and content criteria. An uncertain result cannot confirm that all files were submitted.',
      '交付判项涉及文件清单、正文要求和内容判据覆盖情况。结果不确定时，不能据此确认文件已交齐。',
    )}</p>}
    <p>{t(
      'Listed calculations received the answer and returned complete, nonempty output. These records cannot confirm what the reviewer read, whether the code used the answer or whether the result was correct.',
      '仅列出已传入答卷且完整返回非空输出的核算编号。记录无法证明验收者读过材料、程序用过答卷或核算结果正确。',
    )}</p>
  </div>;
}

function Materials({ item }: { item: Observation }) {
  const { t } = useI18n();
  const { files, recorded, delivered = [], calculationIds = [] } = item;
  const results = {
    pass: t('Passed', '通过'), fail: t('Failed', '未通过'), unknown: t('Undetermined', '未判定'),
    conflict: t('Conflicting evidence', '证据冲突'), uncertain: t('Uncertain', '不确定'), absent: t('No record', '无记录'),
  };
  const sections = {
    input: t('Input', '输入'), answer: t('Answer', '答卷'), actions: t('Actions', '操作记录'),
    check: t('Checks', '检查结果'), reference: t('Reference', '参考依据'),
  };
  const join = t(', ', '、');
  const none = t('None recorded', '未记录');
  return <>
    <p className="flex flex-wrap gap-x-4 gap-y-1">
      <strong className="font-medium">{t('System result in this report', '本次系统检查')} {results[recorded]}</strong>
      {files && <>
        <span>{files.declared
          ? t('Files with a reference or explicit criterion', '有参考或明确判项的文件') + ' ' + files.withCriteria + '/' + files.declared
          : t('No files declared', '未要求交付文件')}</span>
        <span>{t('Original delivery check', '交付判项原结果')} {results[files.inventory]}</span>
      </>}
    </p>
    <p className="flex flex-wrap gap-x-4 gap-y-1 text-muted">
      <span>{t('Sections returned in full by the tool', '工具完整返回的区段')} {delivered.map(key => sections[key]).join(join) || none}</span>
      <span>{t('Offline calculation IDs', '离线核算编号')} {calculationIds.map(n => '#' + n).join(join) || none}</span>
    </p>
  </>;
}

export function CheckRecord({ check, grouped = false }: { check: AnswerCheck; grouped?: boolean }) {
  const { t } = useI18n();
  const { observation, initialCheck, references, disputes, supplements, disputeItems } = check;
  const results = {
    pass: t('Passed', '通过'), fail: t('Failed', '未通过'), uncertain: t('Uncertain', '不确定'),
    unknown: t('Unknown', '结果未知'), conflict: t('Conflicting evidence', '证据冲突'),
  };
  const detailedDisputes = disputeItems?.filter((item) => item.cite || item.criterion || item.reason) ?? [];
  return <div className="grid gap-1 text-xs">
    {observation && <Materials item={observation} />}
    {initialCheck && <p className="flex flex-wrap gap-x-4 gap-y-1 text-muted">
      <span>{t('Reviewer’s initial view', '验收初判')} {results[initialCheck.initial]}</span>
      <span>{t('System grade at the time', '当时系统判分')} {results[initialCheck.recorded]}</span>
    </p>}
    {references.map((ref, index) => <p key={index} className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
      <span className={ref.outcome === 'unresolved' ? 'text-warn' : 'text-muted'}>
        {ref.outcome === 'corrected' ? t('Reference corrected', '判分依据已更正')
          : ref.outcome === 'confirmed' ? t('Reference confirmed', '判分依据已确认')
          : t('Reference unresolved', '判分依据未核实')}
      </span>
      {'method' in ref && ref.method === 'possibilities' && <span>{t('Complete delivery alternatives', '整组文件的合规组合')}</span>}
      {'method' in ref && ref.method === 'predicate' && <span>{t('Programmatic check', '判定程序核验')}</span>}
      <span className={changed(ref) ? 'font-medium' : undefined}>
        {t('Check before review', '单项原判')} {results[ref.before]} → {t('After review', '复核后')} {results[ref.after]}
      </span>
    </p>)}
    {!!disputes && <p className="text-warn">{t('Outstanding grading objections', '仍有判分异议')} {disputes}</p>}
    {!!supplements && <p>{t('Reviewer notes on ungraded checks', '未判定项的验收补充意见')} {supplements}</p>}
    {detailedDisputes.map((item, index) => <p key={`dispute-${index}`} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-muted">
      <span className={item.ungraded ? undefined : 'text-warn'}>
        {item.ungraded ? t('Ungraded note', '未判定补充') : t('Grading dispute', '判分分歧')}
        {item.cite ? ` (${item.cite})` : ''}
      </span>
      {item.criterion && <span className="font-mono">{t('Criterion', '判项')} {item.criterion}</span>}
      {item.reason && <span className="text-ink">{item.reason}</span>}
    </p>)}
    {observation && !grouped && <details className="customization-goal-details">
      <summary className="text-accent-ink">{t('How to interpret this evidence', '如何理解核对材料')}</summary>
      <EvidenceGuide files={!!observation.files} />
    </details>}
  </div>;
}

export function ReviewSummary({ report, checks }: { report: FieldReport; checks: AnswerCheck[] }) {
  const { t } = useI18n();
  const { disputed, supplements, corrected, changed, unresolved } = reviewChanges(checks);
  const answers = report.observations?.length;
  const initial = report.initialChecks ?? [];
  const different = initial.filter(disagreement).length;
  return <>
    <strong className="font-medium text-accent-ink">{answers
      ? t('Evidence by answer', '逐份核对材料') : t('Grading review', '判分复核')}</strong>
    {!!answers && <span>{t('Verified answers', '已核实答卷')} {answers}</span>}
    {changed ? <span>{t('Check grades changed', '复核改判')} {changed}</span>
      : corrected && <span>{t('Reference corrected', '判分依据已更正')}</span>}
    {!!unresolved && <span className="text-warn">{t('Unresolved checks', '复核未决')} {unresolved}</span>}
    {!!disputed && <span className="text-warn">{t('Outstanding grading objections', '仍有判分异议')} {disputed}</span>}
    {!!supplements && <span>{t('Notes on ungraded checks', '未判定项的补充意见')} {supplements}</span>}
    {!!initial.length && <span className="text-muted">{t('Initial reviews', '已登记初判')} {initial.length}</span>}
    {!!different && <span className="text-muted">{t('Initial differences', '与当时判分不同')} {different}</span>}
  </>;
}
