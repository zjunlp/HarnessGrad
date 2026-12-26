import { useI18n } from '../../core/preferences';
import type { Answer, Comparison, EvaluationProtocol, Verdict } from '../../../../../customization/contract';
import type { Finding, ScoringPlan } from '../../../../../customization/src/evaluation/types';
import { invalidFor, score } from '../../../../../customization/src/assessment-score';
import { FindingMeasurement } from './ScoringDetails';
import { RequirementSource } from './RequirementSource';

type Translate = ReturnType<typeof useI18n>['t'];

export function ProtocolDetails({ protocol }: { protocol: EvaluationProtocol }) {
  const { t } = useI18n();
  return <details className="customization-goal-details min-w-0 text-sm" data-scenario={protocol.scenario}>
    <summary className="text-accent-ink">
      {t('Shared evaluation protocol', '共同评测约定')}
      <span className="ms-2 text-xs text-muted">
        {protocol.scenario === 'given' ? t('Rules supplied in the input', '规则随题提供')
          : t('Rules retained by the component', '规则由组件保留')}
        <span className="ms-2">{protocol.scenarioEvidence ? t('Source cited', '附原文依据') : t('Inferred', '根据需求推断')}</span>
      </span>
    </summary>
    <div className="mt-2 grid min-w-0 gap-2 rounded-lg bg-inset p-3">
      {protocol.scenarioEvidence && <blockquote className="whitespace-pre-wrap border-s-2 border-line ps-2">
        <span className="me-2 text-xs text-muted">{protocol.scenarioEvidence.source === 'goal' ? t('Goal', '需求') : t('Reference', '资料')}</span>
        {protocol.scenarioEvidence.quote}
      </blockquote>}
      <p className="whitespace-pre-wrap">{protocol.information}</p>
      <dl className="grid gap-2">
        {protocol.requirements.map(item => <div key={item.id} className="border-t border-line pt-2">
          <dt>
            <RequirementSource item={item} localId={item.id} />
            <p className="mt-1 whitespace-pre-wrap">{item.quote}</p>
          </dt>
          <dd className="mt-1 whitespace-pre-wrap text-muted">{item.comparison}</dd>
        </div>)}
      </dl>
    </div>
  </details>;
}

export function verdictLabel(status: Verdict['status'], t: Translate) {
  return {
    pass: t('Pass', '通过'),
    fail: t('Fail', '未通过'),
    uncertain: t('Unverified', '未核实'),
  }[status];
}

function Character({ value }: { value: string }) {
  const { t } = useI18n();
  const title = value === 'EOF' ? t('end of text', '文本结束') : value === 'LF' ? t('line feed', '换行')
    : value === 'CR' ? t('carriage return', '回车') : undefined;
  return <><code>{value}</code>{title && ' (' + title + ')'}</>;
}

function InvalidCriterion({ item }: { item: Verdict }) {
  const { t } = useI18n();
  if (!item.invalidCriterion) return null;
  return <span className="text-warn">{t('Criterion disputed', '判据存疑')}
    {!item.reason.includes(item.invalidCriterion) && ' ' + item.invalidCriterion}
  </span>;
}

type GradeSources = { answer?: string; expected?: string };

export function LineEvidence({ evidence, answer, expected }: GradeSources & { evidence?: Verdict['evidence'] }) {
  const { t } = useI18n();
  if (!Array.isArray(evidence?.lines) || !evidence.lines.length) return null;
  const { source, lines } = evidence;
  if (source !== 'answer' && source !== 'expected') return null;
  const text = source === 'answer' ? answer : expected;
  // Preserve blank lines and whitespace. A gap between citations must not
  // turn two separate fragments into a single purported quote.
  const rows = text?.split('\n');
  return <details className="min-w-0 text-xs" data-line-source={source}>
    <summary className="cursor-pointer text-accent-ink">
      {source === 'answer' ? t('Cited answer lines', '答卷原文') : t('Cited expected lines', '预期原文')} ({lines.length})
    </summary>
    <ol className="mt-1 grid max-h-48 gap-1 overflow-auto rounded-md bg-inset p-2">
      {lines.map((line, index) => {
        const value = Number.isSafeInteger(line) && line > 0 ? rows?.[line - 1] : undefined;
        return <li key={index} className="flex items-baseline gap-2">
          <span className="shrink-0 text-muted tabular-nums">{t(`Line ${line}`, `第 ${line} 行`)}</span>
          {value === undefined ? <span className="text-warn">{t('Line unavailable', '原文行不可用')}</span>
            : <code className="min-w-0 whitespace-pre-wrap text-ink">{value}</code>}
        </li>;
      })}
    </ol>
  </details>;
}

export function findingExpected(item: Finding, scoring?: ScoringPlan, expected?: string) {
  if (!scoring) return expected;
  const matched = scoring.criteria.filter(c => c.id === item.id);
  return matched.length === 1 ? matched[0].expected : undefined;
}

export function findingAnswer(item: Finding, answer?: string, artifacts?: Answer['artifacts']) {
  if (!item.path) return answer;
  return artifacts && Object.hasOwn(artifacts, item.path) ? artifacts[item.path] : undefined;
}

type GradeProps = GradeSources & {
  verdict: Verdict; reassessed?: Comparison; scoring?: ScoringPlan; artifacts?: Answer['artifacts'];
};

function Findings({ findings, reassessed, answer, expected, scoring, artifacts }: Omit<GradeProps, 'verdict'> & { findings: Finding[] }) {
  const { t } = useI18n();
  return <ul className="mt-1 grid min-w-0 gap-2">
    {findings.map((item, index) => <li key={index} data-finding={item.status} className="grid gap-1 border-t border-line pt-2">
      <p className="whitespace-pre-wrap">
        <strong className={'me-2 text-xs ' + ({ pass: 'text-ok', fail: 'text-bad', uncertain: 'text-warn' })[item.status]}>
          {verdictLabel(item.status, t)}
        </strong>
        {item.requirement}
      </p>
      {reassessed && invalidFor(reassessed, item.requirement) ? <span className="text-muted">
        {t('Excluded from scoring', '本项不计分')}</span> : <InvalidCriterion item={item} />}
      <p className="whitespace-pre-wrap text-muted">{item.reason}</p>
      <FindingMeasurement item={item} />
      <LineEvidence evidence={item.evidence} answer={findingAnswer(item, answer, artifacts)}
        expected={findingExpected(item, scoring, expected)} />
    </li>)}
  </ul>;
}

export function Grade({ verdict, reassessed, answer, expected, scoring, artifacts }: GradeProps) {
  const { t } = useI18n();
  const { difference, findings, initialFindings, reason } = verdict;
  const status = reassessed ? score(reassessed, verdict) ?? 'uncertain' : verdict.status;
  return <div className="grid min-w-0 gap-2 text-sm">
    <div className="flex flex-wrap items-baseline gap-2">
      <span className={'badge ' + ({ pass: 'badge--ok', fail: 'badge--bad', uncertain: 'badge--warn' })[status]}>
        {verdictLabel(status, t)}
      </span>
      {!reassessed && !findings?.some(item => item.invalidCriterion === verdict.invalidCriterion) && <InvalidCriterion item={verdict} />}
      <p className="min-w-0 flex-[1_1_12rem] whitespace-pre-wrap text-muted">
        {status === verdict.status ? reason : t('Only valid requirements count toward this grade.', '按仍然有效的要求计分。')}
      </p>
    </div>
    <LineEvidence evidence={verdict.evidence} answer={answer} expected={expected} />
    {difference && <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 rounded-md bg-inset p-2 text-xs">
      <strong>{t(`First difference at character ${difference.position}`, `首处差异在第 ${difference.position} 个字符`)}</strong>
      <span>{t('Actual', '实际')} <Character value={difference.actual} /></span>
      <span>{t('Expected', '预期')} <Character value={difference.expected} /></span>
    </div>}
    {!!findings?.length && <details className="customization-goal-details" open={verdict.status !== 'pass'}>
      <summary className="text-accent-ink">{t('Grades by requirement', '逐项判定')} {findings.length}</summary>
      <Findings findings={findings} reassessed={reassessed} answer={answer} expected={expected} scoring={scoring} artifacts={artifacts} />
    </details>}
    {!!initialFindings?.length && <details className="customization-goal-details">
      <summary className="text-accent-ink">{t('Initial findings', '原始逐项判定')} {initialFindings.length}</summary>
      <Findings findings={initialFindings} answer={answer} expected={expected} scoring={scoring} artifacts={artifacts} />
    </details>}
  </div>;
}

export function Reassessment({ record, labels, answers, expected, scoring }: {
  record: NonNullable<Comparison['reassessment']>; labels: string[]; answers: (Answer | undefined)[]; expected?: string;
  scoring?: ScoringPlan;
}) {
  const { t } = useI18n();
  const decision = {
    confirmed: t('Criterion confirmed', '判据有效'),
    invalid: t('Invalid criterion', '判据无效'),
    unresolved: t('Criterion unverified', '判据未核实'),
  }[record.outcome];
  return <aside className="grid min-w-0 gap-2 rounded-lg border border-line p-3 text-sm" data-reassessment={record.outcome}>
    <p className="whitespace-pre-wrap"><strong className="me-2">{decision}</strong>{record.reason}</p>
    {!!record.affected?.length && <p className="whitespace-pre-wrap text-muted">
      <strong className="me-2">{t('Affected requirements', '受影响项')}</strong>{record.affected.join(t(', ', '、'))}
    </p>}
    {(record.original || record.candidate) && <details className="customization-goal-details">
      <summary className="text-accent-ink">{t('View original grades', '查看原始判定')}</summary>
      <div className="mt-2 grid min-w-0 gap-3">
        {[record.original, record.candidate].map((verdict, i) => verdict && <section key={i}>
          <h4 className="mb-1 font-medium">{labels[i]}</h4>
          <Grade verdict={verdict} answer={answers[i]?.output} expected={expected} scoring={scoring} artifacts={answers[i]?.artifacts} />
        </section>)}
      </div>
    </details>}
  </aside>;
}
