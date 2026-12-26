import type { Comparison, Run } from '../../../../../customization/contract';
import { summarizeChoicesForEvaluation } from '../../../../../customization/src/delivery-field';
import type { ScopedReplacementChoice, ScopedReuseChoice } from '../../../../../customization/src/field/choice-contract';
import type { FieldArea, FieldLink, FieldReport, OpinionValidity } from '../../../../../customization/src/field/types';
import { useI18n } from '../../core/preferences';
import { answerId, caseId, reviewComplete, showCase, unsealedCase } from './caseLinks';
import { answerChecks, CheckRecord, EvidenceGuide, ReviewSummary } from './FieldChecks';
import { FieldScope } from './RunAssessment';
import { AdviceRisks } from './AdviceRisks';

type Translate = ReturnType<typeof useI18n>['t'];
type Review = { run: Run; round?: number };
type Reference = Pick<FieldLink, 'comparison' | 'side' | 'repeat'>;

function selectionLabels(run: Run, t: Translate) {
  return {
    adopt: t('Use the candidate within scope', '建议在限定范围内使用候选版'),
    keep: run.baselineId ? t('Keep the baseline', '建议保留对照版') : t('Keep the original', '建议保留原版'),
    alternatives: t('Choose between the two versions', '两版各有取舍'),
    no_selection: t('No version recommended', '暂不推荐版本'),
  };
}

function superseded(run: Run, report: FieldReport) {
  return report.withdrawn !== undefined || run.assessment?.recommendation === 'stale';
}

function AccessScopeNotice() {
  const { t } = useI18n();
  return <p className="text-xs text-muted">{t('Some text was omitted due to access boundaries or redaction.', '部分内容因授权边界或脱敏要求未展示。')}</p>;
}

function actionLabels(t: Translate) {
  return {
    trial: t('Try on a limited basis', '有限试用'),
    use: t('Use under the stated conditions', '按所述条件使用'),
    avoid: t('Do not use for now', '暂不使用'),
    replace: t('Switch to the candidate', '建议换用候选版'),
    retain: t('Keep the starting version', '建议保留起始版'),
    split: t('Choose by use case', '根据用途分别使用两版'),
    defer: t('Undecided', '尚未决定'),
  };
}

function validityLabel(validity: OpinionValidity, t: Translate) {
  switch (validity) {
    case 'invalidated': return t('Invalidated', '已失效');
    case 'superseded': return t('Superseded', '已替代');
    case 'pending_review': return t('Pending review', '待复核');
    case 'withheld_access': return t('Conditions omitted by access boundary', '适用条件受授权边界限制未展示');
    default: return undefined;
  }
}

function effectiveFindingValidity(finding: FieldReport['findings'][number]): OpinionValidity {
  if (finding.validity === 'withheld_access' || !finding.text.trim()) return 'withheld_access';
  return finding.validity ?? 'valid';
}

// An action with a withheld explanation must stay hidden even indirectly,
// for example through a reminder specific to the recommended version.
function choiceValidity(
  report: FieldReport,
  area: 'reuse' | 'replacement',
  item: Pick<ScopedReuseChoice, 'findingId' | 'action' | 'condition' | 'validity'> & { side?: FieldLink['side'] }
    | Pick<ScopedReplacementChoice, 'findingId' | 'action' | 'condition' | 'validity'> & { side?: FieldLink['side'] },
): OpinionValidity {
  if (item.validity === 'withheld_access') return 'withheld_access';
  if (item.findingId) {
    const linked = report.findings.find((f, idx) => (f.id?.trim() || `F-${idx + 1}`) === item.findingId);
    if (linked) {
      const fv = effectiveFindingValidity(linked);
      if (fv === 'withheld_access') return 'withheld_access';
      return item.validity ?? fv;
    }
  }
  const matching = report.findings.filter(f =>
    f.area === area &&
    f.action === item.action &&
    (!item.side ||
      (f.target && 'side' in f.target && f.target.side === item.side) ||
      f.links.some(l => l.side === item.side)) &&
    (!item.condition || !f.condition || f.condition === item.condition),
  );
  if (matching.length && matching.every(f => effectiveFindingValidity(f) === 'withheld_access')) {
    return 'withheld_access';
  }
  return item.validity ?? 'valid';
}

function linkedFindingReason(report: FieldReport, findingId?: string): string | undefined {
  if (!findingId) return undefined;
  return report.findings.find((f, idx) => (f.id?.trim() || `F-${idx + 1}`) === findingId)?.validityReason;
}

function hasPostCompletionInvalidation(run: Run, report: FieldReport): boolean {
  const isInvalidated = (v?: OpinionValidity) =>
    v === 'invalidated' || v === 'superseded' || v === 'pending_review';
  return Boolean(
    run.delivery?.supplementRestriction ||
    run.regradeSuspension ||
    run.userVerification?.recommendationConstrained ||
    run.opinionRevisions?.length ||
    run.opinions?.some(op => isInvalidated(op.validity)) ||
    report.findings.some(f => isInvalidated(f.validity)) ||
    report.choices?.reuse.some(c => isInvalidated(c.validity)) ||
    report.choices?.replacement.some(c => isInvalidated(c.validity)),
  );
}

function postCompletionNotices(run: Run, report: FieldReport, t: Translate): string[] {
  const notices: string[] = [];
  const push = (text?: string) => {
    const trimmed = text?.trim();
    if (trimmed && !notices.includes(trimmed)) notices.push(trimmed);
  };
  push(run.delivery?.supplementRestriction?.reason);
  if (run.regradeSuspension?.reason) {
    push(t('Scoped regrade suspended: ', '共同判据重判暂缓：') + run.regradeSuspension.reason);
  }
  if (run.userVerification?.recommendationConstrained) {
    push(
      run.userVerification.constraintReason ||
      t('User-only verification constrained this recommendation.', '用户单独核验已限制本推荐。'),
    );
  }
  if (run.opinionRevisions?.length) {
    push(t(
      `${run.opinionRevisions.length} formal opinion revision${run.opinionRevisions.length === 1 ? '' : 's'} recorded.`,
      `已记录 ${run.opinionRevisions.length} 条正式意见更正或反驳。`,
    ));
  }
  for (const op of run.opinions ?? []) {
    if (op.validity === 'invalidated' || op.validity === 'superseded' || op.validity === 'pending_review') {
      push(op.validityReason);
    }
  }
  for (const f of report.findings) {
    if (f.validity === 'invalidated' || f.validity === 'superseded' || f.validity === 'pending_review') {
      push(f.validityReason);
    }
  }
  for (const item of report.choices?.reuse ?? []) {
    if (item.validity === 'invalidated' || item.validity === 'superseded' || item.validity === 'pending_review') {
      push(item.validityReason);
    }
  }
  for (const item of report.choices?.replacement ?? []) {
    if (item.validity === 'invalidated' || item.validity === 'superseded' || item.validity === 'pending_review') {
      push(item.validityReason);
    }
  }
  return notices;
}

function CurrentRisks({ run, report }: { run: Run; report: FieldReport }) {
  const observations = run.assessment?.observations;
  if (!observations || !report.choices) return null;
  const candidate = !!run.acceptance?.candidate;
  const normalizedReuse = report.choices.reuse.map(item => {
    const validity = choiceValidity(report, 'reuse', item);
    return validity === item.validity ? item : { ...item, validity };
  });
  const normalizedReplacement = report.choices.replacement.map(item => {
    const validity = choiceValidity(report, 'replacement', item);
    return validity === item.validity ? item : { ...item, validity };
  });
  const summary = summarizeChoicesForEvaluation({
    ...report.choices,
    reuse: candidate ? normalizedReuse : normalizedReuse.filter(item => item.side === 'original'),
    replacement: candidate ? normalizedReplacement : [],
  });
  const { first, repeats } = observations.selected;
  const original = candidate ? observations.baseline : observations.selected;
  // The batch includes unrecorded reservations. Subtract all recorded first
  // attempts, including those without receipts. No per-case data is needed.
  const { ready, reviewed, hold, open } = report.choices.batch;
  const recorded = first.passed + first.failed + first.unverified + first.unmeasured;
  const absent = Math.max(0, ready + reviewed + hold + open - recorded);
  return <AdviceRisks evidence={{
    reuse: candidate ? summary.reuse : 'undecided',
    originalReuse: summary.originalReuse,
    replacement: candidate ? summary.replacement : 'undecided',
    reuseChoices: summary.reuseChoices,
    replacementChoices: summary.replacementChoices,
    failed: first.failed, unverified: first.unverified, missing: first.unmeasured + absent,
    repeatFailed: repeats.failed, repeatUnverified: repeats.unverified, repeatMissing: repeats.unmeasured,
    originalFailed: original && original.first.failed + original.repeats.failed,
    originalUnverified: original && original.first.unverified + original.repeats.unverified,
    originalMissing: original && original.first.unmeasured + original.repeats.unmeasured + (candidate ? 0 : absent),
  }} />;
}

function UseAdvice({ report, candidate }: { report: FieldReport; candidate?: number }) {
  const { t } = useI18n();
  if (!report.choices) return null;
  const { batch: { ready, reviewed, hold, open }, reuse, replacement } = report.choices;
  const actions = actionLabels(t);
  const total = ready + reviewed + hold + open;
  const hidden = t('Conditions omitted by access boundary', '适用条件受授权边界限制未展示');
  const activeReplacements = replacement.filter(item => choiceValidity(report, 'replacement', item) === 'valid');
  const activeReviewedPairs = activeReplacements.length
    ? (activeReplacements.reduce((max, item) => Math.max(max, item.reviewedPairs ?? 0), 0) || report.choices.reviewedPairs || 0)
    : 0;
  return <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2" data-use-advice>
    <dt className="text-muted">{t('First answers', '本批首答')}</dt>
    <dd>
      {total ? <>
        <strong className="font-medium">{t((ready + reviewed) + ' of ' + total + ' usable',
          total + ' 份中有 ' + (ready + reviewed) + ' 份可用')}</strong>
        {!!hold && <span className="ms-3 text-warn">{t(hold + ' on hold', hold + ' 份暂缓')}</span>}
        {!!open && <span className="ms-3">{t(open + ' unresolved', open + ' 份未确认')}</span>}
        {!!reviewed && <p className="text-xs text-muted">{t(
          'The reviewer checked the contents of ' + reviewed + ' usable submissions separately. Their system grades remain inconclusive.',
          '其中 ' + reviewed + ' 份由验收者补充核对内容，系统判分仍为未判定。')}</p>}
      </> : t('No results available', '暂无结果')}
    </dd>
    <dt className="text-muted">{t('Next time', '下次使用')}</dt>
    <dd className="grid gap-1">
      {(['candidate', 'original'] as const).flatMap(side =>
        reuse.filter(item => item.side === side).map((item, idx) => {
          const validity = choiceValidity(report, 'reuse', item);
          const withheld = validity === 'withheld_access';
          const inactive = validity === 'invalidated' || validity === 'superseded' || validity === 'pending_review';
          const reason = item.validityReason ?? linkedFindingReason(report, item.findingId);
          return <p key={`${side}-${item.findingId ?? idx}`} data-validity={validity}>
            <span className="me-2">{side === 'candidate' ? t('Candidate', '候选版') : t('Starting version', '起始版')}</span>
            {withheld ? hidden : <>
              {actions[item.action]}
              {item.condition && <span className="ms-2 text-xs text-muted">({item.condition})</span>}
              {inactive && <span className="ms-2 text-xs font-medium text-warn">{validityLabel(validity, t)}</span>}
              {inactive && reason && <span className="block text-xs text-muted">{reason}</span>}
            </>}
          </p>;
        }),
      )}
      {!reuse.length && actions.defer}
    </dd>
    {!!candidate && <>
      <dt className="text-muted">{t('Switch versions', '更换版本')}</dt>
      <dd className="grid gap-1">
        {replacement.length ? replacement.map((item, idx) => {
          const validity = choiceValidity(report, 'replacement', item);
          const withheld = validity === 'withheld_access';
          const inactive = validity === 'invalidated' || validity === 'superseded' || validity === 'pending_review';
          const reason = item.validityReason ?? linkedFindingReason(report, item.findingId);
          return <p key={item.findingId ?? idx} data-validity={validity}>
            {withheld ? hidden : <>
              {actions[item.action]}
              {item.condition && <span className="ms-2 text-xs text-muted">({item.condition})</span>}
              {inactive && <span className="ms-2 text-xs font-medium text-warn">{validityLabel(validity, t)}</span>}
              {inactive && reason && <span className="block text-xs text-muted">{reason}</span>}
            </>}
          </p>;
        }) : (report.coverage.pairs ? actions.defer : report.coverage.bothVersions
          ? t('Both versions ran. The checks alone cannot establish an improvement.', '已测两版，现有判据不足以确认改善。')
          : t('No paired trial to support a switch', '没有同题对照，尚不能判断换版收益'))}
        {!!activeReviewedPairs && <p className="text-xs text-muted">{t(
          'Comparisons assessed by the reviewer in this advice: ' + activeReviewedPairs + '. These do not count as automatic gains.',
          '这项建议引用了 ' + activeReviewedPairs + ' 组由验收者补核内容的对照，未计入自动确认的改善。')}</p>}
      </dd>
    </>}
  </dl>;
}

function Advice({ report, candidate, current }: { report: FieldReport; candidate?: number; current?: Run }) {
  const { t } = useI18n();
  const hasAssessment = report.findings.some(item => item.area === 'batch' && item.assessment);
  const ungraded = report.disputes?.some(item => item.ungraded) || report.observations?.some(item => item.recorded === 'unknown');
  return <div className="grid gap-1.5">
    {report.choices ? <UseAdvice report={report} candidate={candidate} /> : <p className="text-base/6 font-medium whitespace-pre-wrap">
      {report.recommendation || t('Recommendation text unavailable', '建议正文不可用')}
    </p>}
    {!report.choices && (hasAssessment || ungraded) && <p className="text-xs text-muted">{ungraded && report.selection !== 'no_selection'
      ? t('The reviewer can recommend a specific use even when a system check is inconclusive. The recommendation does not change any grade.',
        '系统未能判定时，验收者仍可根据答卷提出限定用途的建议。建议不会改变系统判分。')
      : t('The reviewer’s views apply only to the cited findings and do not change any grade.',
        '验收意见仅针对所引答卷和具体陈述，不会改变系统判分。')}</p>}
    {current && <CurrentRisks run={current} report={report} />}
    {!!report.limitations.length && <ul className="grid list-disc gap-1 ps-5 text-sm text-muted"
      aria-label={t('Scope and limitations', '适用范围与限制')}>
      {report.limitations.map((text, i) => <li key={i} className="whitespace-pre-wrap">{text}</li>)}
    </ul>}
  </div>;
}

export function FieldDecision({ run }: { run: Run }) {
  const { t } = useI18n();
  const space = run.acceptance;
  if (!run.fieldReview || !space || !reviewComplete(run.stage, space)) return null;
  const report = space.field?.report;
  const current = report && !superseded(run, report);
  const updates = current ? postCompletionNotices(run, report, t) : [];
  const postInvalidated = current ? hasPostCompletionInvalidation(run, report) : false;
  const hasWithheld = Boolean(
    space.field?.withheld ||
    report?.findings.some(f => effectiveFindingValidity(f) === 'withheld_access') ||
    run.opinions?.some(op => op.validity === 'withheld_access'),
  );
  const version = space.candidate ? t('Revision ' + space.candidate, '候选第 ' + space.candidate + ' 版')
    : run.baselineId ? t('Baseline', '对照版') : t('Original', '原版');
  return <section id="customization-decision" className="grid gap-2 border-t border-line pt-3 text-sm">
    <h3 className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
      <span className="font-semibold">{t('Independent recommendation', '独立试用建议')}</span>
      <span className="text-xs text-muted">{t('Tested', '受测版本')} {version}</span>
      {current ? <>
        {!report.choices && report.recommendation && <span className="font-medium">{selectionLabels(run, t)[report.selection]}</span>}
        {postInvalidated && <span className="text-warn">{t('Post-completion updates apply', '存在后续失效或更正')}</span>}
      </>
        : <span className="text-warn">{!report ? t('No recommendation available', '暂无独立建议')
          : report.withdrawn !== undefined ? t('Withdrawn', '已撤回，建议失效') : t('No longer valid', '建议已失效')}</span>}
    </h3>
    {current && !!updates.length && <ul className="grid list-disc gap-1 ps-5 text-xs text-warn" data-opinion-updates>
      {updates.map((text, i) => <li key={i} className="whitespace-pre-wrap">{text}</li>)}
    </ul>}
    {current ? <Advice report={report} candidate={space.candidate} current={run} /> : report?.withdrawn &&
      <p className="whitespace-pre-wrap text-warn">{report.withdrawn}</p>}
    {current && <FieldScope assessment={run.assessment} />}
    {hasWithheld && <AccessScopeNotice />}
  </section>;
}

// Only resolve public case coordinates in this review. An observation ID
// identifies the reviewer's private record and is never a path or a DOM ID.
function Citation({ link, rows, round }: { link: Reference; rows?: Comparison[]; round?: number }) {
  const { t } = useI18n();
  const { comparison, side, repeat } = link;
  const first = unsealedCase(rows, comparison);
  const row = repeat === undefined ? first : unsealedCase(first?.repetitions, repeat);
  const id = caseId(comparison, round);
  const answer = answerId(id, side, repeat);
  const label = [
    t('Case ' + comparison, '用例 ' + comparison),
    side === 'candidate' ? t('Candidate', '候选版') : t('Starting version', '起始版'),
    repeat === undefined ? t('First answer', '首答') : t('Repeat ' + repeat, '同题复测 ' + repeat),
  ].join(' / ');
  if (!row || row.kind !== first?.kind || !(row[side] || row.executionIds?.[side] || row.error))
    return <span className="text-muted">{label} ({t('Unavailable', '记录不可用')})</span>;
  return <button type="button" className="text-start text-accent-ink hover:underline"
    aria-controls={answer} onClick={() => showCase(id, answer)}>{label}</button>;
}

type Evidence = { report: FieldReport; rows?: Comparison[]; round?: number };

function Findings({ report, rows, round }: Evidence) {
  const { t } = useI18n();
  const assessments = {
    meets: t('Meets the stated requirements', '达标'),
    violates: t('Falls short of the stated requirements', '未达标'),
    undetermined: t('Undetermined', '无法判定'),
  };
  const areas: Record<FieldArea, string> = {
    batch: t('This batch', '本批任务'),
    reuse: t('Future use', '后续复用'),
    replacement: t('Replacement', '更换版本'),
    permission: t('Permissions', '操作权限'),
  };
  return <dl className="grid min-w-0 gap-2">
    {(Object.keys(areas) as FieldArea[]).map(area => {
      const findings = report.findings.filter(item => item.area === area);
      return <div key={area} data-area={area} className="hg-field-finding grid grid-cols-[7rem_minmax(0,1fr)] gap-x-3 border-t border-line pt-2">
        <dt className="font-medium">{areas[area]}</dt>
        <dd className="grid gap-2">
          {findings.length ? findings.map((finding, i) => {
            const { id, text, links, assessment, action, condition, validityReason, supersededBy, authorNote } = finding;
            const validity = effectiveFindingValidity(finding);
            const withheld = validity === 'withheld_access';
            const inactive = validity === 'invalidated' || validity === 'superseded' || validity === 'pending_review';
            return <div key={id ?? i} className="grid gap-1" data-validity={validity}>
              {withheld ? <p className="text-muted">
                {validityReason || t('Conditions omitted by access boundary', '适用条件受授权边界限制未展示')}
              </p> : <>
                {(action || condition || inactive) && <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                  {action && <span className="text-xs font-medium">{actionLabels(t)[action]}</span>}
                  {condition && <span className="text-xs text-muted">({condition})</span>}
                  {inactive && <span className="text-xs font-medium text-warn">
                    {validityLabel(validity, t)}
                    {supersededBy ? ` (${supersededBy})` : ''}
                  </span>}
                </div>}
                {area === 'batch' && assessment && <p className="text-xs text-muted">
                  {t('Reviewer’s view on this statement only', '验收者对本条的判断')} <strong className="font-medium text-ink">{assessments[assessment]}</strong>
                </p>}
                <p className="whitespace-pre-wrap">{text}</p>
                {inactive && validityReason && <p className="text-xs text-warn whitespace-pre-wrap">{validityReason}</p>}
                {authorNote && <p className="text-xs text-muted whitespace-pre-wrap">{authorNote}</p>}
              </>}
              <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
                {links.map((link, j) => <Citation key={j} rows={rows} round={round} link={link} />)}
              </div>
            </div>;
          }) : <p className="text-muted">{t('No finding reported', '未给出结论')}</p>}
          {area === 'permission' && <p className="text-xs text-muted">
            {t('This review grants no permissions.', '试用建议不授予操作权限。')}
          </p>}
        </dd>
      </div>;
    })}
  </dl>;
}

function GradingReview({ report, rows, round }: Evidence) {
  const { t } = useI18n();
  const checks = [...answerChecks(report).values()].flat().sort((a, b) =>
    a.comparison - b.comparison || (a.repeat ?? 0) - (b.repeat ?? 0) || b.side.localeCompare(a.side));
  if (!checks.length) return null;
  return <details className="customization-goal-details text-xs" data-field-grades>
    <summary className="hg-review-summary"><ReviewSummary report={report} checks={checks} /></summary>
    <div className="mt-2 grid gap-2">
      {!!report.observations?.length && <EvidenceGuide files={report.observations.some(item => item.files)} />}
      {!!report.initialChecks?.length && <p className="text-muted">{t(
        'The reviewer recorded an initial view before seeing the system grade. This alone cannot change a grade.',
        '验收者在查看系统判分前登记初判。初判只供对照，不会自动改分。',
      )}</p>}
      {!!report.coverage.referenceReviews?.length && <p className="text-muted">{t(
        'Reviews are counted per check on each answer. A changed check may leave the overall answer result unchanged.',
        '每份答卷按判项分别记录。单项改判后，整份答卷的结果仍可能不变。',
      )}</p>}
      {checks.some(check => check.disputes) && <p className="text-warn">{t(
        'The reviewer still disputes some grades. Counts reflect the checks recorded in this report.',
        '验收者对部分判分仍有异议。统计沿用本报告记录的检查结果。',
      )}</p>}
      <ul className="grid gap-2">
        {checks.map((check, index) => <li key={index}
          className="hg-review-answer grid items-baseline gap-x-5 gap-y-1 border-t border-line pt-2">
          <Citation link={check} rows={rows} round={round} />
          <CheckRecord check={check} grouped />
        </li>)}
      </ul>
    </div>
  </details>;
}

function Coverage({ report, rows, round, historical }: Evidence & { historical?: boolean }) {
  const { t } = useI18n();
  const { cases, inputs, reserved, reservedTotal, unseen, repeats, pairs, missing, exceptions } = report.coverage;
  const states = {
    fail: t('Failed', '未通过'), conflict: t('Conflicting evidence', '证据冲突'), unknown: t('Unknown', '结果未知'),
  };
  return <section className="grid gap-2">
    <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-xs text-muted tabular-nums">
      <h3 className="text-sm font-semibold text-ink">{t('Trial coverage', '实测范围')}</h3>
      {historical && <span className="text-warn">{t('Historical report', '历史报告')}</span>}
      <span>{t('Cases', '用例')} {cases}</span>
      <span>{t('Distinct inputs', '不同输入')} {inputs}</span>
      {reservedTotal > 0 && <span>{t('Reserved cases answered', '预留用例已答')} {reserved}/{reservedTotal}</span>}
      <span>{t('Unseen inputs', '新预留输入')} {unseen}</span>
      <span>{t('Same-input repeats', '同题复测')} {repeats}</span>
      <span>{t(report.coverage.reviewablePairs?.length ? 'Automatically assessed pairs' : 'Matched pairs', report.coverage.reviewablePairs?.length ? '自动判分的同题对照' : '同题对照')} {pairs}</span>
      {!!report.coverage.reviewablePairs?.length && <span>{t('Pairs with incomplete content checks', '缺少内容判据的同题对照')} {report.coverage.reviewablePairs.length}</span>}
    </div>
    {!!report.coverage.reusedFiles?.length && <details className="customization-goal-details text-xs">
      <summary className="text-accent-ink">{t('Cases reusing the same files', '复用整组附件的用例')} {report.coverage.reusedFiles.length}</summary>
      <p className="mt-2 text-muted">{t(
        'These tasks still count as trials and may ask different questions. Identical sets of input file contents do not count again as unseen, even when renamed.',
        '这些任务可能问了不同的问题，作答与对照仍保留。整组附件内容相同，即使文件改名也不重复计作新输入。')}</p>
      {report.coverage.reusedFiles.map(({ comparison, from }) => {
        const id = caseId(comparison, round);
        const label = t('Case ' + comparison, '用例 ' + comparison);
        return <div key={comparison} className="mt-1 flex flex-wrap gap-3">
          {unsealedCase(rows, comparison) ? <button type="button" className="text-accent-ink hover:underline"
            aria-controls={id} onClick={() => showCase(id)}>{label}</button> : label}
          <span>{from === 'development' ? t('Used in development', '开发时用过') : from === 'reserved'
            ? t('Shared with another reserved case', '与其他预留用例共用') : t('Used in a prior review', '此前验收用过')}</span>
        </div>;
      })}
    </details>}
    <GradingReview report={report} rows={rows} round={round} />
    {report.recordedTools && <details className="customization-goal-details text-xs">
      <summary className="hg-review-summary text-accent-ink">
        {t('Records requested', '申请调阅的记录')} {report.recordedTools.requestedAnswers}
        <span>{t('Offline Python calculations', 'Python 离线核算')} {report.recordedTools.computations}</span>
      </summary>
      {report.recordedTools.computations > 0 && <p className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-muted">
        <span>{t('Complete results for current submissions', '对应本轮答卷且输出完整的核算')} {report.recordedTools.currentResults}</span>
        <span>{t('Distinct answers supplied to those calculations', '传入这些核算的不同答卷')} {report.recordedTools.includedAnswers}</span>
      </p>}
      <p className="mt-1 text-muted">
        {t('A request may cover only part of a record. It does not show how much was read.',
          '调阅按不同答卷记录计数，可能只涉及部分内容，无法确认实际阅读范围。')}
        {report.recordedTools.computations > 0 && t(' Complete output does not guarantee a correct calculation.',
          '输出完整也不能保证核算正确。')}
      </p>
    </details>}
    {!!missing.length && <p className="text-warn">
      {t('Missing answers for reserved cases', '未取得可核实答卷的预留用例')} {missing.map(n => '#' + n).join(t(', ', '、'))}
    </p>}
    {!!exceptions.length && <div className="grid gap-1.5 rounded-lg bg-inset p-3 text-xs">
      <h4 className="font-medium">{t('Counterexamples and unresolved results', '反例与未决结果')}</h4>
      {(Object.keys(states) as (keyof typeof states)[]).map(state => {
        const records = exceptions.filter(item => item.state === state);
        return records.length > 0 && <div key={state} className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
          <strong className={state === 'fail' ? 'text-bad' : 'text-warn'}>{states[state]} {records.length}</strong>
          {records.map((link, i) => <Citation key={i} rows={rows} round={round} link={link} />)}
        </div>;
      })}
    </div>}
  </section>;
}

export function FieldReview({ run, round }: Review) {
  const { t } = useI18n();
  const review = round ? run.rounds?.[round - 1] : run;
  if (!run.fieldReview || !reviewComplete(run.stage, run.acceptance) || review?.acceptance?.status !== 'completed') return null;
  const { report, withheld } = review.acceptance.field ?? {};
  if (!report) return null;
  const historical = !!round || superseded(run, report);
  return <section className="grid min-w-0 gap-3 text-sm" aria-label={t('Independent trial', '独立试用')}>
    <Coverage report={report} rows={review.comparisons} round={round} historical={historical} />
    {historical ? <details className="customization-goal-details">
      <summary className="text-warn">{t('Earlier recommendation (no longer valid)', '历史建议（已失效）')}</summary>
      <div className="mt-2 grid gap-3">
        {round && report.withdrawn && <p className="text-warn">{report.withdrawn}</p>}
        {!report.choices && <p className="font-medium">{selectionLabels(run, t)[report.selection]}</p>}
        <Advice report={report} candidate={review.acceptance.candidate} />
        <Findings report={report} rows={review.comparisons} round={round} />
      </div>
    </details> : <Findings report={report} rows={review.comparisons} />}
    {round && (withheld || report.findings.some(f => effectiveFindingValidity(f) === 'withheld_access')) && <AccessScopeNotice />}
  </section>;
}
