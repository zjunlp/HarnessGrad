import { useI18n } from '../../core/preferences';
import type { Run } from '../../../../../customization/contract';
import type { ProbeContrast, TrialDiagnosis } from '../../../../../customization/src/diagnosis-contract';

type Translate = ReturnType<typeof useI18n>['t'];

function version(candidate: number, t: Translate) {
  return candidate ? t(`Revision ${candidate}`, `第 ${candidate} 版`) : t('Baseline', '起始版');
}

function example(id: number, t: Translate) {
  return t(`Trial ${id}`, `试用 ${id}`);
}

function Result({ diagnosis }: { diagnosis?: TrialDiagnosis }) {
  const { t } = useI18n();
  if (!diagnosis) return <span className="text-muted">{t('No result', '暂无结果')}</span>;
  const label = {
    pass: t('Passed', '通过'),
    fail: t('Failed', '未通过'),
    gain: t('Fail → pass', '未通过 → 通过'),
    regression: t('Pass → fail', '通过 → 未通过'),
    uncertain: t('Inconclusive', '待确认'),
    ungraded: t('Ungraded', '未评分'),
  }[diagnosis.result];
  const color = {
    pass: 'text-ok', fail: 'text-bad', gain: 'text-ok', regression: 'text-bad',
    uncertain: 'text-warn', ungraded: 'text-muted',
  }[diagnosis.result];
  return <span className={color} data-outcome={diagnosis.result}>{label}</span>;
}

function Contrast({ contrast }: { contrast: ProbeContrast }) {
  const { t } = useI18n();
  return <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
    <dt className="text-muted">{t('Expected', '预期做法')}</dt><dd>{contrast.expected}</dd>
    <dt className="text-muted">{t('Alternative', '另一种做法')}</dt><dd>{contrast.alternative}</dd>
  </dl>;
}

export function CustomizationAnalysis({ run, onOpen }: { run: Run; onOpen?: (revision: number) => void }) {
  const { t } = useI18n();
  const attempts = run.attempts ?? [];
  const probes = run.diagnosticProbes ?? [];
  const exchanges = (run.collaboration?.exchanges ?? []).filter(
    exchange => Boolean(exchange.findings?.length || exchange.focus || exchange.files?.length),
  );
  const predictions = attempts.flatMap(({ hypothesis }, i) =>
    hypothesis ? [{ candidate: i + 1, hypothesis }] : []);
  const versions = [run.baselineDiagnostics, ...attempts.map(a => a.diagnostics)];
  const numbers = new Set([
    ...versions.flatMap(rows => rows?.map(row => row.example) ?? []),
    ...probes.map(probe => probe.example),
  ]);
  if (!numbers.size && !exchanges.length && !predictions.length) return null;

  const trials = run.comparisons?.filter(row => row.kind === 'development');
  return <details id="customization-analysis" className="customization-goal-details min-w-0 text-sm">
    <summary className="text-accent-ink">{t('Trial diagnosis and revisions', '试用诊断与改进')}</summary>
    <div className="mt-3 grid min-w-0 gap-4 text-ink [overflow-wrap:anywhere]">
      <p className="text-xs text-muted">
        {t('Arrows compare each revision with the baseline on the same public trial. The results alone cannot establish the cause.',
          '箭头对比同一公开试用中起始版和各修订版的表现。单凭结果无法确定原因。')}
      </p>
      {!!numbers.size && <div className="grid gap-3">
        {[...numbers].sort((a, b) => a - b).map(id => {
          const probe = probes.find(item => item.example === id);
          return <section className="grid gap-2 border-t border-line pt-2" key={id} data-trial={id}>
            <h4 className="font-medium">{example(id, t)}<span className="ms-2">{trials?.[id - 1]?.check.label}</span></h4>
            {probe && <div className="grid gap-1">
              <p className="text-xs text-muted">
                {t(`Added for ${version(probe.candidate, t)}`, `针对${version(probe.candidate, t)}补测`)}
                {probe.review && t(` / Review ${probe.review}, finding ${probe.finding}`, `，审查 ${probe.review}，发现 ${probe.finding}`)}
              </p>
              <p>{probe.purpose}</p>
              {probe.contrast && <Contrast contrast={probe.contrast} />}
            </div>}
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1">
              {versions.map((rows, candidate) => {
                const diagnosis = rows?.find(result => result.example === id);
                return <div className="contents" key={candidate}>
                  <dt className="text-muted">{version(candidate, t)}</dt>
                  <dd className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                    <Result diagnosis={diagnosis} />
                    {diagnosis?.observations.map((fact, i) =>
                      <span key={i} className="text-xs text-muted">{fact}</span>)}
                  </dd>
                </div>;
              })}
            </dl>
          </section>;
        })}
      </div>}

      {!!predictions.length && <section className="grid gap-3 border-t border-line pt-3">
        <h4 className="font-medium">{t('Hypotheses recorded before testing', '试用前提出的改进假设')}</h4>
        {predictions.map(({ candidate, hypothesis }) => <div className="grid gap-1" key={candidate}>
          <p className="font-medium">{version(candidate, t)}
            <span className="ms-2 text-xs font-normal text-muted">
              {t('Based on', '依据')} {version(hypothesis.candidate, t)}  {hypothesis.examples.map(i => example(i, t)).join(' / ')}
            </span>
          </p>
          <p><span className="me-2 text-xs text-muted">{t('Possible cause', '可能原因')}</span>{hypothesis.cause}</p>
          <p><span className="me-2 text-xs text-muted">{t('Prediction', '可验证的预测')}</span>{hypothesis.prediction}</p>
          {onOpen && <button type="button" className="justify-self-start text-start text-accent-ink hover:underline" onClick={() => onOpen(candidate)}>
            {t('View changes', '查看改动')} · {attempts[candidate - 1].changes.join(t(', ', '、'))}</button>}
        </div>)}
      </section>}

      {exchanges.map((exchange, index) => <section className="grid gap-2 border-t border-line pt-3" key={exchange.id}>
        <h4 className="font-medium">
          {t(`Peer review ${index + 1}`, `验收核查 ${index + 1}`)}  {version(exchange.candidate, t)}
        </h4>
        <p className="text-xs text-muted">
          {[
            exchange.examples?.length ? exchange.examples.map(i => example(i, t)).join(' / ') : '',
            exchange.files?.length ? exchange.files.map(f => f.path ? `${f.component}/${f.path}` : f.component).join(', ') : '',
            exchange.focus ?? '',
          ].filter(Boolean).join(' · ')}
        </p>
        {exchange.reply && <p>{exchange.reply}</p>}
        {exchange.findings?.map((finding, i) => <div className="grid gap-1 border-s-2 border-line ps-3" key={i}>
          <p className="text-xs text-muted">
            {t(`Finding ${i + 1}`, `发现 ${i + 1}`)}  <code>{finding.component}/{finding.path}</code>
            {finding.example != null && <span className="ms-2">{example(finding.example, t)}</span>}
          </p>
          <p>{finding.risk}</p>
          {finding.evidence && <p className="text-xs text-muted">
            <span className="me-2">{t('Evidence', '定位依据')}</span>{finding.evidence}
          </p>}
          {finding.purpose && <p><span className="me-2 text-xs text-muted">{t('Suggested probe', '建议反例')}</span>{finding.purpose}</p>}
          {finding.contrast && <Contrast contrast={finding.contrast} />}
        </div>)}
      </section>)}
    </div>
  </details>;
}
