import { useI18n } from '../../core/preferences';
import type { Comparison } from '../../../../../customization/contract';
import type { Finding, GradeRevision, GradingRecord, ScoringPlan } from '../../../../../customization/src/evaluation/types';
import { caseAnswer } from './caseDiff';

type Translate = ReturnType<typeof useI18n>['t'];

function methodName(kind: Finding['kind'], t: Translate) {
  switch (kind) {
    case 'text': return t('Exact text', '逐字比对');
    case 'bytes': return t('Byte comparison', '字节比对');
    case 'files': return t('File inventory', '交付文件清单');
    case 'service': return t('Service call check', '服务调用核对');
    case 'environment': return t('Task environment check', '任务环境验收');
    case 'csv': return t('CSV fields', 'CSV 字段比对');
    case 'json': return t('JSON fields', 'JSON 字段比对');
    case 'model': return t('Model review', '模型评审');
    case 'python': return t('Python check', 'Python 校验');
  }
}

function outcomeName(value: Finding['outcome'], t: Translate) {
  switch (value) {
    case 'pass': return t('Pass', '通过');
    case 'fail': return t('Fail', '未通过');
    case 'uncertain': return t('Unverified', '未核实');
    case 'clarify': return t('Needs clarification', '需澄清');
    case 'not_applicable': return t('Not applicable', '不适用');
    case 'error': return t('Scoring error', '评分出错');
    default: return t('Not recorded', '未记录');
  }
}

export function FindingMeasurement({ item }: { item: Finding }) {
  const { t } = useI18n();
  const { id, kind, path, observation, outcome, metric } = item;
  const detail = outcome && outcome !== item.status ? outcomeName(outcome, t) : undefined;
  const evidence = observation !== item.reason ? observation : undefined;
  if (!id && !kind && !path && !evidence && !metric && !detail) return null;
  return <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1 text-xs text-muted" data-outcome={outcome}>
    {id && <code>{id}</code>}
    {kind && <span>{methodName(kind, t)}</span>}
    {path && <code className="break-all">{path}</code>}
    {detail && <span className="text-warn">{detail}</span>}
    {metric && Number.isFinite(metric.value) && <span>
      {metric.name} <strong className="font-medium text-ink tabular-nums">{metric.value} {metric.unit}</strong>
      <span className="ms-2">{metric.direction === 'higher' ? t('Higher is better', '越高越好') : t('Lower is better', '越低越好')}</span>
    </span>}
    {evidence && <p className="w-full whitespace-pre-wrap">{evidence}</p>}
  </div>;
}

function ValidationChecks({ checks }: Pick<GradingRecord, 'checks'>) {
  const { t } = useI18n();
  if (!checks.length) return null;
  return <section className="grid min-w-0 gap-2">
    <h4 className="font-medium">{t('Validation checks passed', '验证用例通过')} {checks.filter(c => c.passed).length}/{checks.length}</h4>
    <ul className="grid min-w-0 gap-2">
      {checks.map(({ name, expected, actual, passed, reason, expectedValues, actualValues, triggered, source, joint }, index) => {
        const ids = new Set([...Object.keys(expected), ...Object.keys(actual)]);
        return <li className="grid min-w-0 gap-1 border-s-2 border-line ps-3" key={index}>
          <p><span className={passed ? 'me-2 text-ok' : 'me-2 text-warn'}>
            {passed ? t('Check passed', '验证通过') : t('Check failed', '验证未通过')}
          </span>{name}
            {source && <span className="ms-2 text-muted">{source === 'reviewer' ? t('Reviewer control', '验收方对照')
              : t('Author control', '编写方对照')}</span>}
          </p>
          {triggered && <p>{t('Criteria that rejected the control', '拒绝此对照的判项')} {triggered.join(t(', ', '、')) || t('None', '无')}</p>}
          {joint && <p className="text-warn">{t('Joint check. This control cannot isolate the target criterion.',
            '联合验证，无法单独确认目标判项的作用。')}</p>}
          {[...ids].map(id => <div key={id} className="flex flex-wrap gap-x-3 gap-y-1">
            <code>{id}</code>
            <span>{t('Expected', '预期')} {outcomeName(expected[id], t)}</span>
            <span>{t('Actual', '实际')} {outcomeName(actual[id], t)}</span>
            {expectedValues && Object.hasOwn(expectedValues, id) && <span className="tabular-nums">
              {t('Expected value', '预期值')} {expectedValues[id]} / {t('Measured value', '实测值')} {actualValues?.[id] ?? '—'}
            </span>}
          </div>)}
          {reason && <p className="whitespace-pre-wrap text-muted">{reason}</p>}
        </li>;
      })}
    </ul>
  </section>;
}

export function Methods({ grading, scoring }: { grading?: GradingRecord; scoring?: ScoringPlan }) {
  const { t } = useI18n();
  if (!grading && !scoring) return null;
  // Use only public method fields and recorded check outcomes. Plans can
  // contain executable scripts, parameters and the raw control submissions.
  const methods = grading?.methods ?? scoring?.criteria ?? [];
  const status = grading ? {
    validated: t('Method validated', '评分方法已验证'),
    invalid: t('Invalid method', '评分方法无效'),
    error: t('Validation error', '验证出错'),
  }[grading.status] : t('No validation record', '暂无验证记录');
  return <details className="customization-goal-details min-w-0 text-xs" data-grading={grading?.status}>
    <summary className="text-accent-ink">
      {t('Scoring methods', '评分方法')} {methods.length}
      <span className={grading?.status === 'validated' ? 'ms-2 text-muted' : 'ms-2 text-warn'}>{status}</span>
    </summary>
    <div className="mt-2 grid min-w-0 gap-3 rounded-lg bg-inset p-3">
      {grading?.version && <p className="text-muted">{t('Scoring version', '评分版本')} <code className="break-all">{grading.version}</code></p>}
      {grading?.reason && <p className="whitespace-pre-wrap">{grading.reason}</p>}
      {!!grading?.checks.length && <p className="text-muted">{t(
        'These controls test the scoring method. Task results are shown with the answers.',
        '正反对照只检验评分方法，实际任务结果见答卷。')}</p>}
      {!!methods.length && <ul className="grid min-w-0 gap-2">
        {methods.map(({ id, requirement, kind, path, trace }, index) => <li key={index}
          className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <code>{id}</code>
          <span className="font-medium">{methodName(kind, t)}</span>
          {path && <code className="break-all">{path}</code>}
          {trace && <span className="text-muted">{t('Includes execution records', '含执行记录')}</span>}
          {!!grading?.methods[index]?.reads?.length && <span className="text-muted">
            {t('Accessible evidence', '可读证据')} <code>{grading.methods[index].reads.join(', ')}</code>
          </span>}
          <span className="min-w-0 flex-[1_1_14rem] whitespace-pre-wrap">{requirement}</span>
        </li>)}
      </ul>}
      {grading && <ValidationChecks checks={grading.checks} />}
    </div>
  </details>;
}

function Review({ revision, number }: { revision: GradeRevision; number: number }) {
  const { t, language } = useI18n();
  const { at, reason, status, dispute, basis, affected, version } = revision;
  const time = new Date(at);
  const decision = status && {
    reviewing: t('Under review', '复核中'),
    upheld: t('Original grade upheld', '维持原判'),
    unresolved: t('Unresolved dispute', '争议未解决'),
    approved: t('Regrading approved', '已批准复评'),
    applied: t('Regraded', '已复评'),
  }[status];
  return <>
    <h4 className="flex flex-wrap items-baseline gap-x-3 gap-y-1 font-medium">
      {t(`Review ${number}`, `第 ${number} 次复核`)}
      {decision && <span className={status === 'unresolved' ? 'text-warn' : undefined}>{decision}</span>}
      {Number.isFinite(time.getTime()) && <time className="text-xs text-muted" dateTime={time.toISOString()}>
        {time.toLocaleString(language)}
      </time>}
    </h4>
    {dispute && <p className="whitespace-pre-wrap">
      <strong className="me-2">{dispute.kind === 'program' ? t('Scoring program disputed', '评分程序存疑') : t('Grade disputed', '评分存疑')}</strong>
      {dispute.criterion && <code className="me-2">{dispute.criterion}</code>}
      {dispute.reason}
      {!!dispute.inputLines?.length && <span className="ms-2 text-xs text-muted">
        {t('Input lines', '输入行号')} {dispute.inputLines.join(', ')}
      </span>}
    </p>}
    {reason && reason !== dispute?.reason && <p className="whitespace-pre-wrap">{reason}</p>}
    {basis && <p className="whitespace-pre-wrap"><strong className="me-2">{t('Review evidence', '复核依据')}</strong>{basis}</p>}
    {!!affected?.length && <p>{t('Affected requirements', '受影响项')} {affected.join(t(', ', '、'))}</p>}
    {!!revision.retained?.length && <p>{t('Retained criteria', '保留判项')} {revision.retained.join(t(', ', '、'))}</p>}
    {revision.authority && <p>{t('Decision by', '裁定方')} {revision.authority === 'user' ? t('User', '用户') : t('Reviewer', '验收方')}</p>}
    {version && <p className="text-xs text-muted">
      {t('Version after review', '复核后版本')} <code className="break-all">{version}</code>
    </p>}
  </>;
}

type Props = { row: Comparison; labels: string[]; Grade: typeof import('./EvaluationDetails').Grade };

export function ScoringDetails({ row, labels, Grade }: Props) {
  const { t } = useI18n();
  const { grading, revisions, check } = row;
  return <>
    <Methods grading={grading} scoring={check.scoring} />
    {!!revisions?.length && <details className="customization-goal-details min-w-0 text-sm">
      <summary className="text-accent-ink">{t('Regrading history', '复评记录')} {revisions.length}</summary>
      <ol className="mt-2 grid min-w-0 gap-3">
        {revisions.map((revision, index) => {
          const { scoring, grading, original, candidate } = revision;
          return <li key={index} className="grid min-w-0 gap-2 border-s-2 border-line ps-3">
            <Review revision={revision} number={index + 1} />
            {(grading || scoring || original || candidate) && <strong className="text-xs text-muted">
              {t('Before review', '复核前记录')}
            </strong>}
            <Methods grading={grading} scoring={scoring} />
            {[original, candidate].map((verdict, i) => verdict && <section key={i} className="grid min-w-0 gap-1">
              <h5 className="font-medium">{labels[i]}</h5>
              <Grade verdict={verdict} answer={(i ? row.candidate : row.original)?.output}
                artifacts={caseAnswer(i ? row.candidate : row.original, check.fileTask)?.artifacts}
                scoring={scoring} expected={scoring || check.fileTask ? undefined : check.expected} />
            </section>)}
          </li>;
        })}
      </ol>
    </details>}
  </>;
}
