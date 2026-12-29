import { useI18n } from '../../core/preferences';
import type { Answer, Comparison, EvaluationProtocol, Verdict } from '../../../../../customization/contract';
import type { Finding, ScoringPlan } from '../../../../../customization/src/evaluation/types';
import { score } from '../../../../../customization/src/assessment-score';
import { FindingMeasurement } from './ScoringDetails';
import { RequirementSource } from './RequirementSource';

type Translate = ReturnType<typeof useI18n>['t'];

export function ProtocolDetails({ protocol }: { protocol: EvaluationProtocol }) {
  const { t } = useI18n();
  return <details className="customization-goal-details min-w-0 text-sm" data-scenario={protocol.scenario}>
    <summary className="text-accent-ink">
      {t('Shared evaluation protocol', '共同评测约定')}
      {protocol.interpretationVersion && <span className="ms-2 text-xs text-muted">
        {t('Interpretation', '委托解释')} v{protocol.interpretationVersion}
      </span>}
      <span className="ms-2 text-xs text-muted">
        {protocol.scenario === 'given' ? t('Rules supplied in the input', '规则随题提供')
          : protocol.scenario === 'retained' ? t('Rules retained by the component', '规则由组件保留')
            : protocol.scenario === 'mixed' ? t('Some rules supplied in the input', '部分规则随题提供')
              : t('Rule source unknown', '规则来源未定')}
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
  verdict: Verdict; gradedCase?: Comparison; scoring?: ScoringPlan; artifacts?: Answer['artifacts'];
};

function Findings({ findings, answer, expected, scoring, artifacts, verdict }: Omit<GradeProps, 'verdict' | 'gradedCase'> & { findings: Finding[]; verdict?: Verdict }) {
  const { t } = useI18n();
  return <ul className="mt-1 grid min-w-0 gap-2">
    {findings.map((item, index) => <li key={index} data-finding={item.status} className="grid gap-1 border-t border-line pt-2">
      <p className="whitespace-pre-wrap">
        {item.outcome !== 'not_applicable' && <strong className={'me-2 text-xs ' +
          (item.disputed ? 'text-warn' : { pass: 'text-ok', fail: 'text-bad', uncertain: 'text-warn' }[item.status])}>
          {item.disputed && t('Disputed · recorded grade ', '有异议 · 原判 ')}{verdictLabel(item.status, t)}
        </strong>}
        {item.requirement}
      </p>
      <InvalidCriterion item={item} />
      <p className="whitespace-pre-wrap text-muted">{item.reason}</p>
      <FindingMeasurement item={item} reused={!!verdict?.reusedFrom} />
      <LineEvidence evidence={item.evidence} answer={findingAnswer(item, answer, artifacts)}
        expected={findingExpected(item, scoring, expected)} />
    </li>)}
  </ul>;
}

export function Grade({ verdict, gradedCase, answer, expected, scoring, artifacts }: GradeProps) {
  const { t } = useI18n();
  const { difference, findings, initialFindings, reason } = verdict;
  const status = gradedCase && !verdict.disputed ? score(gradedCase, verdict) ?? 'uncertain' : verdict.status;
  return <div className="grid min-w-0 gap-2 text-sm">
    <div className="flex flex-wrap items-baseline gap-2">
      <span className={'badge ' + (verdict.disputed ? 'badge--warn' : { pass: 'badge--ok', fail: 'badge--bad', uncertain: 'badge--warn' }[status])}>
        {verdict.disputed && t('Disputed · recorded grade ', '有异议 · 原判 ')}{verdictLabel(status, t)}
      </span>
      {!findings?.some(item => item.invalidCriterion === verdict.invalidCriterion) && <InvalidCriterion item={verdict} />}
      <p className="min-w-0 flex-[1_1_12rem] whitespace-pre-wrap text-muted">
        {status !== verdict.status && <>{t('Recorded grade ', '原始判定 ')}{verdictLabel(verdict.status, t)} · </>}{reason}
      </p>
    </div>
    {verdict.reusedFrom && <span className="text-xs text-muted">{t('Reused grade', '沿用原判')}</span>}
    <LineEvidence evidence={verdict.evidence} answer={answer} expected={expected} />
    {difference && <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 rounded-md bg-inset p-2 text-xs">
      <strong>{t(`First difference at character ${difference.position}`, `首处差异在第 ${difference.position} 个字符`)}</strong>
      <span>{t('Actual', '实际')} <Character value={difference.actual} /></span>
      <span>{t('Expected', '预期')} <Character value={difference.expected} /></span>
    </div>}
    {!!findings?.length && <details className="customization-goal-details" open={verdict.disputed || verdict.status !== 'pass'}>
      <summary className="text-accent-ink">{t('Grades by requirement', '逐项判定')} {findings.length}</summary>
      <Findings findings={findings} verdict={verdict} answer={answer} expected={expected} scoring={scoring} artifacts={artifacts} />
    </details>}
    {!!initialFindings?.length && <details className="customization-goal-details">
      <summary className="text-accent-ink">{t('Initial findings', '原始逐项判定')} {initialFindings.length}</summary>
      <Findings findings={initialFindings} answer={answer} expected={expected} scoring={scoring} artifacts={artifacts} />
    </details>}
  </div>;
}
