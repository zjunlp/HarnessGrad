import type { FieldLink, FieldReport } from '../../../../../customization/src/field/types';
import { useI18n } from '../../core/preferences';

type Address = Pick<FieldLink, 'comparison' | 'side' | 'repeat'>;
type Observation = NonNullable<FieldReport['observations']>[number];
type Dispute = NonNullable<FieldReport['disputes']>[number];
export type AnswerCheck = Address & {
  observation?: Observation;
  disputes: number;
  supplements: number;
  disputeItems?: Dispute[];
};

// A single review may cover the starting version, the candidate and several
// repeats. Keep the public coordinates separate for each answer.
export function answerChecks(report?: FieldReport) {
  const cases = new Map<number, AnswerCheck[]>();
  const answers = new Map<string, AnswerCheck>();
  const get = ({ comparison, side, repeat }: Address) => {
    const key = [comparison, side, repeat].join('/');
    const found = answers.get(key);
    if (found) return found;
    const entry: AnswerCheck = { comparison, side, repeat, disputes: 0, supplements: 0 };
    answers.set(key, entry);
    if (!cases.has(comparison)) cases.set(comparison, []);
    cases.get(comparison)!.push(entry);
    return entry;
  };
  for (const item of report?.observations ?? []) get(item).observation = item;
  for (const item of report?.disputes ?? []) {
    const entry = get(item.link);
    (entry.disputeItems ??= []).push(item);
    if (item.state === 'historical' || item.state === 'pending_review') continue;
    if (item.ungraded) entry.supplements++;
    else entry.disputes++;
  }
  return cases;
}

function pendingReview(check: AnswerCheck) {
  return check.disputeItems?.some(item => item.state === 'pending_review' && !item.ungraded);
}

export function hasReview(check: AnswerCheck) {
  // A supplement to an ungraded answer must not replace the case or repeat result.
  return !!(check.disputes || pendingReview(check));
}

export function CaseReviewLabel({ checks }: { checks: AnswerCheck[] }) {
  const { t } = useI18n();
  if (!checks.some(hasReview)) return null;
  return <span className="text-warn">
    {checks.some(check => check.disputes) ? t('Grade disputed', '判分有异议') : t('Pending review', '待复核')}
  </span>;
}

export function EvidenceGuide({ files }: { files: boolean }) {
  const { t } = useI18n();
  return <div className="grid gap-1 text-xs text-muted">
    {files && <p>{t(
      'The delivery check covers the file list, reply rules and gaps in content criteria. If the file collection record is missing, delivery cannot be confirmed.',
      '交付判项核对清单、正文要求和内容判据缺口。缺少文件采集记录时，不能据此确认文件已交齐。',
    )}</p>}
    <p>{t(
      'Listed calculations received this answer and returned complete, nonempty output. The record does not establish whether the code used the answer or whether the result was correct.',
      '仅列出传入本份答卷且完整返回非空输出的核算编号。记录无法证明程序实际使用了答卷，也不能保证核算结果正确。',
    )}</p>
  </div>;
}

function Materials({ item }: { item: Observation }) {
  const { t } = useI18n();
  const { files, recorded, calculationIds = [] } = item;
  const results = {
    pass: t('Passed', '通过'), fail: t('Failed', '未通过'), unknown: t('Undetermined', '未判定'),
    conflict: t('Conflicting evidence', '证据冲突'), uncertain: t('Uncertain', '不确定'), absent: t('No record', '无记录'),
  };
  return <>
    <p className="flex flex-wrap gap-x-4 gap-y-1">
      <strong className="font-medium">{t('System result in this report', '本次系统检查')} {results[recorded]}</strong>
      {files && <>
        <span>{files.declared
          ? t('Files with a reference or explicit criterion', '有参考或明确判项的文件') + ' ' + files.withCriteria + '/' + files.declared
          : t('No files declared', '未要求交付文件')}</span>
        {!!files.presenceOnly && <span>{t('No separate content check', '无需单独检查内容')} {files.presenceOnly}</span>}
        {files.missingCriteria && <span className="text-warn">{t('Content criteria incomplete', '内容判据不全')}</span>}
        <span>{t('Original delivery check', '交付判项原结果')} {results[files.inventory]}</span>
      </>}
    </p>
    <p className="text-muted">
      {t('Offline calculation IDs', '离线核算编号')} {calculationIds.map(n => '#' + n).join(t(', ', '、')) || t('None recorded', '未记录')}
    </p>
  </>;
}

export function CheckRecord({ check, grouped = false }: { check: AnswerCheck; grouped?: boolean }) {
  const { t } = useI18n();
  const { observation, disputes, supplements, disputeItems } = check;
  return <div className="grid gap-1 text-xs">
    {observation && <Materials item={observation} />}
    {!!disputes && <p className="text-warn">{t('Outstanding grading objections', '仍有判分异议')} {disputes}</p>}
    {!!supplements && <p>{t('Reviewer notes on ungraded checks', '未判定项的验收补充意见')} {supplements}</p>}
    {disputeItems?.map((item, index) => <p key={`dispute-${index}`} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-muted">
      <span className={item.ungraded || item.state === 'historical' ? undefined : 'text-warn'}>
        {item.ungraded ? t('Ungraded note', '未判定补充') : t('Grading dispute', '判分分歧')}
        {item.cite ? ` (${item.cite})` : ''}
      </span>
      {item.state === 'historical' && <span>{t('Different execution', '针对其他执行记录')}</span>}
      {item.state === 'pending_review' && <span className="text-warn">{t('Scope pending review', '影响范围待复核')}</span>}
      {item.criterion ? <span className="font-mono">{t('Criterion', '判项')} {item.criterion}</span>
        : item.scope === 'criterion' ? t('Criterion ID withheld', '判项编号未公开')
        : item.scope === 'answer' && t('Whole answer', '整份答卷')}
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
  const pending = checks.filter(pendingReview).length;
  const disputed = checks.reduce((sum, check) => sum + check.disputes, 0);
  const supplements = checks.reduce((sum, check) => sum + check.supplements, 0);
  const answers = report.observations?.length;
  return <>
    <strong className="font-medium text-accent-ink">{answers
      ? t('Evidence by answer', '逐份核对材料') : t('Grading review', '判分复核')}</strong>
    {!!answers && <span>{t('Verified submissions', '已核实提交记录')} {answers}</span>}
    {!!pending && <span className="text-warn">{t('Answers pending review', '答卷待复核')} {pending}</span>}
    {!!disputed && <span className="text-warn">{t('Outstanding grading objections', '仍有判分异议')} {disputed}</span>}
    {!!supplements && <span>{t('Notes on ungraded checks', '未判定项的补充意见')} {supplements}</span>}
  </>;
}
