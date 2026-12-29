import { useI18n } from '../../core/preferences';
import type { Comparison, FileTask } from '../../../../../customization/contract';
import { fileCoverage, isReplyCriterion } from '../../../../../customization/src/file-contract';
import type { Finding, GradingRecord, ScoringPlan } from '../../../../../customization/src/evaluation/types';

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

export function FindingMeasurement({ item, reused }: { item: Finding; reused?: boolean }) {
  const { t } = useI18n();
  const { id, kind, path, observation, outcome, metric } = item;
  const detail = outcome && outcome !== item.status ? outcomeName(outcome, t) : undefined;
  const evidence = observation !== item.reason ? observation : undefined;
  if (!id && !kind && !path && !evidence && !metric && !detail) return null;
  return <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1 text-xs text-muted" data-outcome={outcome}>
    {id && <code>{id}</code>}
    {kind && <span>{methodName(kind, t)}</span>}
    {path && <code className="break-all">{path}</code>}
    {reused ? <span>{t('Reused result', '沿用原判')}</span>
      : item.modelInput && <span>{item.modelInput === 'skipped' ? t('Model check skipped', '未送模型核对')
        : t('Input supplied for this grade', '本次判分有送评记录')}</span>}
    {item.contextOnly && <span>{t('Context only', '仅记录环境状态')}</span>}
    {item.presenceOnly && <span>{t('Inventory only', '仅核交付清单')}</span>}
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
    validated: t('Method ready', '评分方法可执行'),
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
        '校验样本只检验评分方法，实际任务结果见答卷。')}</p>}
      {!!methods.length && <ul className="grid min-w-0 gap-2">
        {methods.map(({ id, requirement, kind, path, trace }, index) => <li key={index}
          className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <code>{id}</code>
          <span className="font-medium">{methodName(kind, t)}</span>
          {path && <code className="break-all">{path}</code>}
          {isReplyCriterion({ kind, path }) && <span>{t('Written reply', '答复正文')}</span>}
          {kind === 'python' && !path && <span>{t('Task or joint check', '任务或联合核对')}</span>}
          {kind === 'python' && grading && !grading.checks.some(c => Object.hasOwn(c.actual, id)) &&
            <span className="text-muted">{t('No recorded control result for this check', '该判项没有校验样本的实测结果')}</span>}
          {trace && <span className="text-muted">{t('Includes execution records', '含执行记录')}</span>}
          {!!grading?.methods[index]?.reads?.length && <span className="text-muted">
            {t('Planned access', '计划可读材料')} <code>{grading.methods[index].reads.join(', ')}</code>
          </span>}
          <span className="min-w-0 flex-[1_1_14rem] whitespace-pre-wrap">{requirement}</span>
        </li>)}
      </ul>}
      {grading && <ValidationChecks checks={grading.checks} />}
    </div>
  </details>;
}

function FileScope({ files, grading }: { files?: FileTask; grading?: GradingRecord }) {
  const { t } = useI18n();
  if (!files) return null;
  const missing = grading?.status === 'validated' && fileCoverage(files, grading.methods).unchecked;
  return <>
    {!!files.presenceOnly?.length && <p className="text-xs text-muted">
      {t('No separate content check', '无需单独检查内容')} <code>{files.presenceOnly.join(t(', ', '、'))}</code>
    </p>}
    {missing && !!missing.length && <p className="text-xs text-warn">
      {t('File contents lacking criteria', '缺少内容判据的文件')} <code>{missing.join(t(', ', '、'))}</code>
    </p>}
  </>;
}

export function ScoringDetails({ row }: { row: Comparison }) {
  const { grading, check } = row;
  return <>
    <FileScope files={check.fileTask} grading={grading} />
    <Methods grading={grading} scoring={check.scoring} />
  </>;
}
