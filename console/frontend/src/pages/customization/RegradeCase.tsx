import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ApiError, getJson, postJson } from '../../core/http';
import { useI18n } from '../../core/preferences';
import type { Comparison, ManualRegrade, Run } from '../../../../../customization/contract';
import { metricPairs } from '../../../../../customization/src/contrast-contract';
import { Grade } from './EvaluationDetails';
import { caseAnswer } from './caseDiff';
import { MetricChanges } from './MetricChanges';
import { ScoringDetails } from './ScoringDetails';
import { ScoringEditor } from './ScoringEditor';
import { scoringInput } from './scoringInput';
import { problem, runsPath } from './service';
import { beginRegrade, completeRegrade, pendingRegrades } from './customizationOperations';

type Receipt = Comparison & { manualRegrade: ManualRegrade };
const regradePath = (id: string) => runsPath + '/' + encodeURIComponent(id) + '/regrade';

function verifiedReport(result: Receipt, comparison: number, operationId: string) {
  const report = result?.manualRegrade;
  if (result?.kind !== 'development' || report?.comparison !== comparison || report.operationId !== operationId || !Number.isSafeInteger(report.id) ||
      !report.grading) throw new Error();
  return report;
}

export async function regrade(id: string, comparison: number, reason: string, scoring: NonNullable<Run['scoring']>,
  operationId: string, signal: AbortSignal) {
  const result = await postJson<Receipt>(regradePath(id), { comparison, reason: reason.trim(), scoring, operationId }, { signal });
  return verifiedReport(result, comparison, operationId);
}

export async function checkRegrade(id: string, comparison: number, operationId: string, signal: AbortSignal) {
  const result = await getJson<Receipt>(regradePath(id) + '/' + encodeURIComponent(operationId), { signal, cache: 'no-store' });
  return verifiedReport(result, comparison, operationId);
}

function SavedReport({ report, row, labels, latest }: {
  report: ManualRegrade; row: Comparison; labels: string[]; latest: boolean;
}) {
  const { t, language } = useI18n();
  // Keep this report's methods and grades together. Prior decisions and
  // rulings concern the original run and cannot change this measurement.
  const { kind, source, check, original, candidate } = row;
  const { grading, originalVerdict, candidateVerdict } = report;
  const result: Comparison = { kind, source, check: { ...check, scoring: undefined }, original, candidate,
    grading, originalVerdict, candidateVerdict };
  const at = new Date(report.at);
  return <details className="customization-goal-details min-w-0 text-sm" open={latest || undefined}>
    <summary className="text-accent-ink">
      {t('Manual regrade', '手动复评')} #{report.id}
      {Number.isFinite(at.getTime()) && <time className="ms-2 text-xs text-muted" dateTime={at.toISOString()}>
        {at.toLocaleString(language)}
      </time>}
    </summary>
    <div className="mt-2 grid min-w-0 gap-2 rounded-lg bg-inset p-3">
      <p className="whitespace-pre-wrap">{report.reason}</p>
      {report.operationId && <p className="text-xs text-muted">
        {t('Request ID', '请求编号')} <code>{report.operationId}</code>
      </p>}
      {report.priorVersion && <p className="text-xs text-muted">
        {t('Original scoring version', '原评分版本')} <code className="break-all">{report.priorVersion}</code>
      </p>}
      <ScoringDetails row={result} labels={labels} Grade={Grade} />
      <MetricChanges pairs={metricPairs(result)} />
      {[originalVerdict, candidateVerdict].map((verdict, index) => verdict && <section key={index}>
        <h5 className="mb-2 font-medium">{labels[index]}</h5>
        <Grade verdict={verdict} reassessed={result} answer={(index ? candidate : original)?.output}
          artifacts={caseAnswer(index ? candidate : original, check.fileTask)?.artifacts} />
      </section>)}
    </div>
  </details>;
}

export function RegradeCase({ run, row, labels, number, onRegraded }: {
  run: Run; row: Comparison; labels: string[]; number: number; onRegraded: (report: ManualRegrade) => void;
}) {
  const { t } = useI18n();
  const [reason, setReason] = useState('');
  const [source, setSource] = useState('');
  const [reading, setReading] = useState(false);
  const [pending, setPending] = useState<string>();
  const [unconfirmed, setUnconfirmed] = useState(() => pendingRegrades(run.id, number));
  const [startAnother, setStartAnother] = useState(false);
  const [error, setError] = useState('');
  const [latest, setLatest] = useState<number>();
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    // A reload may already have recovered the reports from the run snapshot.
    for (const report of run.manualRegrades ?? []) {
      if (report.comparison === number && report.operationId && unconfirmed.includes(report.operationId))
        completeRegrade(run.id, number, report.operationId);
    }
  }, [run.id, number, run.manualRegrades, unconfirmed]);
  if ((run.stage !== 'ready' && run.stage !== 'unchanged') || row.kind !== 'development' ||
    row.error || !(row.original || row.candidate)) return null;
  const id = 'customization-regrade-' + number;
  const reports = run.manualRegrades?.filter(r => r.comparison === number) ?? [];
  const outstanding = unconfirmed.filter(id => !reports.some(report => report.operationId === id));
  const ruling = row.reassessment;
  const disputed = ruling && (ruling.outcome !== 'confirmed' || ruling.pendingRuling || ruling.pendingGrade);
  const regradePermission = run.operationPermissions?.regrade;
  const regradeBlocked = regradePermission?.allowed === false;
  const outputs = row.check.fileTask?.deliverables ?? Object.keys(row.check.fileTask?.outputs ?? {});
  const { plan } = scoringInput(source, outputs);
  const busy = reading || !!pending;

  async function requestReport(check?: string) {
    if (busy || request.current) return;
    if (!check && (regradeBlocked || !plan || !reason.trim() || outstanding.length > 0 && !startAnother)) return;
    const controller = new AbortController();
    request.current = controller;
    setError('');
    setPending(check ?? 'submit');
    let operationId = check;
    try {
      operationId ??= beginRegrade(run.id, number, reason, plan!, startAnother);
      const result = check
        ? await checkRegrade(run.id, number, operationId, controller.signal)
        : await regrade(run.id, number, reason, plan!, operationId, controller.signal);
      if (!controller.signal.aborted) {
        completeRegrade(run.id, number, operationId);
        onRegraded(result);
        setLatest(result.id);
        if (!check) {
          setSource('');
          setReason('');
        }
      }
    } catch (e) {
      if (!controller.signal.aborted) {
        if (!check && operationId && e instanceof ApiError && [400, 403, 404, 413, 422].includes(e.status))
          completeRegrade(run.id, number, operationId);
        setError(problem(e, operationId ? t('Could not confirm the report. Check the previous request.',
          '未能确认复评结果，请查询原请求。') : t('Could not save the request ID. Nothing was submitted.',
          '无法保存请求编号，未提交复评。')));
      }
    } finally {
      request.current = null;
      if (!controller.signal.aborted) {
        setUnconfirmed(pendingRegrades(run.id, number));
        setStartAnother(false);
        setPending(undefined);
      }
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void requestReport();
  }

  return <section className="grid min-w-0 gap-2 border-t border-line pt-3">
    {!!reports.length && <div className="grid min-w-0 gap-2" aria-live="polite">
      <p className="text-xs text-muted">
        {t('Manual regrades are separate from the original decision.', '手动复评单独留存，不改变原有采纳决定。')}
      </p>
      {reports.map(report => <SavedReport key={report.id} report={report} row={row} labels={labels} latest={latest === report.id} />)}
    </div>}
    {!!outstanding.length && <div className="grid gap-2 text-xs">
      <p className="text-warn">{t('Regrade unconfirmed. Checking a request does not start a new evaluation.',
        '复评结果未确认。查询原请求不会重新评分。')}</p>
      {outstanding.map(id => <div key={id} className="flex flex-wrap items-center gap-2">
        <code>{id}</code>
        <button type="button" className="btn btn--sm" disabled={busy} onClick={() => void requestReport(id)}>
          {pending === id ? t('Checking…', '查询中…') : t('Check original request', '查询原请求')}
        </button>
      </div>)}
    </div>}
    {regradeBlocked ? <p className="text-xs text-muted" data-regrade-blocked>
      {regradePermission?.reason || t('Regrading is unavailable for this run.', '当前运行暂不可发起复评。')}
    </p> : disputed ? <p className="text-xs text-muted">
      {t('Regrading requires confirmed criteria.', '判据尚未确认，暂不能复评。')}
    </p> : <details className="customization-goal-details min-w-0 text-sm">
      <summary className="text-accent-ink">{t('Regrade saved answers', '复评已保存的答卷')}</summary>
      <form onSubmit={submit} className="mt-2 grid min-w-0 gap-2 rounded-lg border border-line p-3" autoComplete="off">
        <p className="field__hint">
          {t('The report is saved separately. The original run and recommendation stay unchanged.',
            '复评结果单独保存，保留原运行记录和采纳建议。')}
        </p>
        <label htmlFor={id + '-reason'} className="field__label">{t('Reason for regrading', '复评依据')}</label>
        <textarea id={id + '-reason'} required className="textarea text-sm" rows={2} value={reason} readOnly={busy}
          onChange={e => { setReason(e.currentTarget.value); setError(''); }} />
        {!!row.review?.covers?.length && <details className="text-xs">
          <summary>{t('Requirements to cover in the plan', '复评方法需覆盖的要求')}</summary>
          <ul className="mt-1 grid list-disc gap-1 ps-5">
            {row.review.covers.map((item, i) => <li key={i} className="whitespace-pre-wrap">{item}</li>)}
          </ul>
        </details>}
        <ScoringEditor id={id + '-scoring'} value={source} outputs={outputs} busy={busy} onReading={setReading}
          onChange={s => { setSource(s); setError(''); }} />
        {!!outstanding.length && <label className="flex items-center gap-2 text-xs text-warn">
          <input type="checkbox" checked={startAnother} disabled={busy}
            onChange={event => setStartAnother(event.currentTarget.checked)} />
          {t('Start a separate regrade with a new ID. This may incur another charge.',
            '使用新编号另行复评，可能再次计费。')}
        </label>}
        <div className="flex flex-wrap items-center gap-2">
          <button type="submit" className="btn btn--sm" disabled={busy || !reason.trim() || !plan || !!outstanding.length && !startAnother}>
            {pending === 'submit' ? t('Regrading…', '复评中…') : outstanding.length
              ? t('Run another regrade', '另行复评') : t('Run regrade', '开始复评')}
          </button>
          {plan?.criteria.some(c => c.kind === 'model') && <span className="text-xs text-warn">
            {t('Model review may incur charges.', '模型评分可能产生费用。')}
          </span>}
        </div>
      </form>
    </details>}
    {error && <p className="error" role="alert">{error}</p>}
  </section>;
}
