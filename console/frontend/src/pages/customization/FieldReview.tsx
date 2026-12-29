import type { Comparison, Run } from '../../../../../customization/contract';
import type { FieldArea, FieldReport } from '../../../../../customization/src/field/types';
import type { OpinionMeasurement } from '../../../../../customization/src/material-groups';
import { useI18n } from '../../core/preferences';
import { answerId, caseId, reviewComplete, showCase, showTarget, unsealedCase } from './caseLinks';
import type { ExecutionAnswers } from './opinionAnswers';
import { answerChecks, CheckRecord, EvidenceGuide, ReviewSummary } from './FieldChecks';
import { FieldScope } from './RunAssessment';
import { ResearchLinks } from './CustomizationFindings';

type Translate = ReturnType<typeof useI18n>['t'];

function AccessScopeNotice() {
  const { t } = useI18n();
  return <p className="text-xs text-muted">{t('Some text was omitted due to access boundaries or redaction.', '部分内容因授权边界或脱敏要求未展示。')}</p>;
}

export function actionLabels(t: Translate) {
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

// Only resolve public case coordinates in this review. An observation ID
// identifies the reviewer's private record and is never a path or a DOM ID.
type CitationLink = Pick<OpinionMeasurement,
  'comparison' | 'side' | 'repeat' | 'criterion' | 'executionId' | 'caseId' | 'sourceRunId' | 'candidate' | 'installation'>;
type CitationSources = { rows?: Comparison[]; executions?: ExecutionAnswers };
function Citation({ link, rows, executions }: CitationSources & { link: CitationLink }) {
  const { t } = useI18n();
  const { comparison, side, repeat, criterion, installation } = link;
  const direct = !comparison && link.executionId && executions?.get(link.executionId);
  if (direct && (!side || side === direct.ref.side) && repeat === undefined &&
      (!link.sourceRunId || link.sourceRunId === direct.runId) && (!link.caseId || link.caseId === direct.caseId) &&
      (link.candidate === undefined || link.candidate === direct.candidate) &&
      (!installation || (installation.attempt === direct.installation?.attempt && installation.sample === direct.installation.sample))) {
    return <button type="button" className="text-start text-accent-ink hover:underline"
      aria-controls={direct.target.id} onClick={() => showTarget(direct.target)}>
      {direct.label}{criterion && t(' / Criterion ', ' / 判项 ') + criterion}
    </button>;
  }
  const first = unsealedCase(rows, comparison);
  const row = repeat === undefined ? first : unsealedCase(first?.repetitions, repeat);
  const label = [
    installation && t('Reinstall #', '重装 #') + installation.attempt + t(' · Sample ', ' · 样例 ') + installation.sample,
    comparison && t('Case ' + comparison, '用例 ' + comparison),
    !comparison && link.sourceRunId,
    link.candidate && '#' + link.candidate,
    !comparison && link.caseId,
    !comparison && link.executionId,
    side && (side === 'candidate' ? t('Candidate', '候选版') : t('Starting version', '起始版')),
    repeat === undefined ? comparison && side && t('First answer', '首答') : t('Repeat ' + repeat, '同题复测 ' + repeat),
    criterion && t('Criterion ', '判项 ') + criterion,
  ].filter(Boolean).join(' / ');
  if (!comparison || !side || !rows) return <span>{label || t('Evidence reference', '证据引用')}</span>;
  const id = caseId(comparison);
  const answer = answerId(id, side, repeat);
  if (!row || (link.caseId && link.caseId !== first?.caseId) ||
      (link.executionId && row.executionIds?.[side] !== link.executionId) || row.kind !== first?.kind || !(row[side] || row.executionIds?.[side] || row.error))
    return <span className="text-muted">{label} ({t('Unavailable', '记录不可用')})</span>;
  return <button type="button" className="text-start text-accent-ink hover:underline"
    aria-controls={answer} onClick={() => showCase(id, answer)}>{label}</button>;
}

export function OpinionLinks({ links, ...sources }: CitationSources & { links?: CitationLink[] }) {
  if (!links?.length) return null;
  return <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
    {links.map((link, i) => <Citation key={i} {...sources} link={link} />)}
  </div>;
}

type Evidence = { report: FieldReport; rows?: Comparison[] };

function Findings({ report, rows, run }: Evidence & { run: Run }) {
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
      if (!findings.length) return null;
      return <div key={area} data-area={area} className="hg-field-finding grid grid-cols-[7rem_minmax(0,1fr)] gap-x-3 border-t border-line pt-2">
        <dt className="font-medium">{areas[area]}</dt>
        <dd className="grid gap-2">
          {findings.map((finding, i) => {
            const { id, text, links, assessment, action, condition, notices, supersededBy, authorNote } = finding;
            const withheld = finding.withheld || !text.trim();
            return <div key={id ?? i} className="grid gap-1">
              {withheld ? <p className="text-muted">
                {finding.withheld || t('Conditions omitted by access boundary', '适用条件受授权边界限制未展示')}
              </p> : <>
                {(action || condition || supersededBy) && <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                  {action && <span className="text-xs font-medium">{actionLabels(t)[action]}</span>}
                  {condition && <span className="text-xs text-muted">({condition})</span>}
                  {supersededBy && <span className="text-xs font-medium text-warn">
                    {t('Corrected by author', '已由原作者更正')} {supersededBy}
                  </span>}
                </div>}
                {area === 'batch' && assessment && <p className="text-xs text-muted">
                  {t('Reviewer’s view on this statement only', '验收者对本条的判断')} <strong className="font-medium text-ink">{assessments[assessment]}</strong>
                </p>}
                <p className="whitespace-pre-wrap">{text}</p>
                {notices?.map((note, n) => <p key={n} className="text-xs text-warn whitespace-pre-wrap">{note}</p>)}
                {authorNote && <p className="text-xs text-muted whitespace-pre-wrap">{authorNote}</p>}
              </>}
              {!withheld && <OpinionLinks links={links} rows={rows} />}
              {!withheld && <ResearchLinks run={run} originalRefs={finding.originalRefs} />}
            </div>;
          })}
          {area === 'permission' && <p className="text-xs text-muted">
            {t('This review grants no permissions.', '试用建议不授予操作权限。')}
          </p>}
        </dd>
      </div>;
    })}
  </dl>;
}

function GradingReview({ report, rows }: Evidence) {
  const { t } = useI18n();
  const checks = [...answerChecks(report).values()].flat().sort((a, b) =>
    a.comparison - b.comparison || (a.repeat ?? 0) - (b.repeat ?? 0) || b.side.localeCompare(a.side));
  if (!checks.length) return null;
  return <details className="customization-goal-details text-xs" data-field-grades>
    <summary className="hg-review-summary"><ReviewSummary report={report} checks={checks} /></summary>
    <div className="mt-2 grid gap-2">
      {!!report.observations?.length && <EvidenceGuide files={report.observations.some(item => item.files)} />}
      {checks.some(check => check.disputes) && <p className="text-warn">{t(
        'The reviewer still disputes some grades. Counts reflect the checks recorded in this report.',
        '验收者对部分判分仍有异议。统计沿用本报告记录的检查结果。',
      )}</p>}
      <ul className="grid gap-2">
        {checks.map((check, index) => <li key={index}
          className="hg-review-answer grid items-baseline gap-x-5 gap-y-1 border-t border-line pt-2">
          <Citation link={check} rows={rows} />
          <CheckRecord check={check} grouped />
        </li>)}
      </ul>
    </div>
  </details>;
}

function Coverage({ report, rows }: Evidence) {
  const { t } = useI18n();
  const { cases, inputs, repeats, pairs, exceptions, measured } = report.coverage;
  const states = {
    fail: t('Failed', '未通过'), conflict: t('Conflicting evidence', '证据冲突'), unknown: t('Unknown', '结果未知'),
  };
  return <section className="grid gap-2">
    <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-xs text-muted tabular-nums">
      <h3 className="text-sm font-semibold text-ink">{t('Trial coverage', '实测范围')}</h3>
      <span>{t('Cases', '用例')} {cases}</span>
      <span>{t('Distinct inputs', '不同输入')} {inputs}</span>
      <span>{t('Same-input repeats', '同题复测')} {repeats}</span>
      <span>{t('Matched pairs', '同题对照')} {pairs}</span>
    </div>
    {measured && <details className="customization-goal-details text-xs">
      <summary className="text-accent-ink">{t('Graded first answers', '判定明确的首答')}</summary>
      <div className="mt-1 grid gap-1">
        {(['original', 'candidate'] as const).map(side => <div key={side} className="flex flex-wrap gap-x-3">
          <strong>{side === 'candidate' ? t('Candidate', '候选版') : t('Starting version', '起始版')}</strong>
          <span>{t('Graded', '已计分')} {measured[side].length}</span>
          {measured[side].map(comparison => <Citation key={comparison} link={{ comparison, side }} rows={rows} />)}
        </div>)}
      </div>
    </details>}
    {!!report.coverage.reusedFiles?.length && <details className="customization-goal-details text-xs">
      <summary className="text-accent-ink">{t('Cases reusing the same files', '复用整组附件的用例')} {report.coverage.reusedFiles.length}</summary>
      <p className="mt-2 text-muted">{t(
        'These cases reuse the same set of file contents, even if the names differ. Their answers and comparisons remain in the report. Check independence for each requirement.',
        '这些用例的整组附件内容相同，文件名可能不同。报告保留答卷和对比结果，各项要求的独立性需分别核实。')}</p>
      {report.coverage.reusedFiles.map(({ comparison, from }) => {
        const id = caseId(comparison);
        const label = t('Case ' + comparison, '用例 ' + comparison);
        return <div key={comparison} className="mt-1 flex flex-wrap gap-3">
          {unsealedCase(rows, comparison) ? <button type="button" className="text-accent-ink hover:underline"
            aria-controls={id} onClick={() => showCase(id)}>{label}</button> : label}
          <span>{from === 'development' ? t('Used in development', '开发时用过') : from === 'reserved'
            ? t('Used by another case in this review', '本次复核的其他用例已用过') : t('Used in a prior review', '此前验收用过')}</span>
        </div>;
      })}
    </details>}
    <GradingReview report={report} rows={rows} />
    {report.recordedTools && <details className="customization-goal-details text-xs">
      <summary className="hg-review-summary text-accent-ink">
        {t('Records requested', '申请调阅的记录')} {report.recordedTools.requestedAnswers}
        <span>{t('Offline Python calculations', 'Python 离线核算')} {report.recordedTools.computations}</span>
      </summary>
      {report.recordedTools.computations > 0 && <p className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-muted">
        <span>{t('Complete results for current submissions', '对应当前答卷且输出完整的核算')} {report.recordedTools.currentResults}</span>
        <span>{t('Distinct answers supplied to those calculations', '传入这些核算的不同答卷')} {report.recordedTools.includedAnswers}</span>
      </p>}
      <p className="mt-1 text-muted">
        {t('Each answer is counted once. A request may cover only part of its record.',
          '同一份答卷只计一次，调阅请求可能只涉及部分内容。')}
        {report.recordedTools.computations > 0 && t(' Complete output does not guarantee a correct calculation.',
          '输出完整也不能保证核算正确。')}
      </p>
    </details>}
    {!!exceptions.length && <div className="grid gap-1.5 rounded-lg bg-inset p-3 text-xs">
      <h4 className="font-medium">{t('Counterexamples and unresolved results', '反例与未决结果')}</h4>
      {(Object.keys(states) as (keyof typeof states)[]).map(state => {
        const records = exceptions.filter(item => item.state === state);
        return records.length > 0 && <div key={state} className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
          <strong className={state === 'fail' ? 'text-bad' : 'text-warn'}>{states[state]} {records.length}</strong>
          {records.map((link, i) => <Citation key={i} rows={rows} link={link} />)}
        </div>;
      })}
    </div>}
  </section>;
}

export function FieldReview({ run }: { run: Run }) {
  const { t } = useI18n();
  const { acceptance, comparisons } = run;
  if (!run.fieldReview || !acceptance || !reviewComplete(run.stage, acceptance)) return null;
  const { report, withheld } = acceptance.field ?? {};
  if (!report) return withheld ? <AccessScopeNotice /> : null;
  return <section className="grid min-w-0 gap-3 text-sm" aria-label={t('Independent delivery review', '交付版独立复核')}>
    <h3 className="font-medium">{t('Independent review by the acceptance agent', '验收 Agent 独立复核')} · {acceptance.candidate
      ? t('Tested revision ', '受测候选版 ') + acceptance.candidate : t('Starting version', '起始版')}</h3>
    <Coverage report={report} rows={comparisons} />
    <FieldScope assessment={run.assessment} />
    {report.limitations.map((text, i) => <p key={i} className="whitespace-pre-wrap text-warn">{text}</p>)}
    {!run.opinions?.some(op => op.source === 'field_finding') &&
      <Findings run={run} report={report} rows={comparisons} />}
    {(withheld || report.findings.some(f => f.withheld || !f.text.trim())) && <AccessScopeNotice />}
  </section>;
}
