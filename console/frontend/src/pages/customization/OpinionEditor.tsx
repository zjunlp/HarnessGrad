import { useRef, useState } from 'react';
import { operationId } from './customizationOperations';
import type { Run } from '../../../../../customization/contract';
import type { OpinionEvidenceRef, UserOpinionInput } from '../../../../../customization/src/material-groups';
import { postJson } from '../../core/http';
import { useI18n } from '../../core/preferences';
import type { ExecutionAnswers } from './opinionAnswers';
import { problem, runsPath } from './service';

export function OpinionEditor({ run, executions, refresh }: { run: Run; executions: ExecutionAnswers; refresh?: () => void }) {
  const { t } = useI18n();
  const [basis, setBasis] = useState('');
  const [targetId, setTargetId] = useState('');
  const [version, setVersion] = useState('');
  const [shared, setShared] = useState(false);
  const [comparison, setComparison] = useState('');
  const [pending, setPending] = useState(false);
  const retry = useRef<{ payload: string; id: string } | null>(null);
  const [notice, setNotice] = useState('');
  const target = run.opinions?.find(item => item.id === targetId);
  const correct = target?.author === 'user';
  const audience = correct ? target.audience ?? 'shared' : shared && target?.audience !== 'private' ? 'shared' : 'private';
  const missing = Boolean(targetId && (!target || (correct && target.supersededBy)));
  const answers: OpinionEvidenceRef[] = (run.comparisons ?? []).flatMap((first, i) =>
    [first, ...(first.repetitions ?? [])].flatMap((row, repeat) =>
      (['original', 'candidate'] as const).flatMap(side => row[side] ? [{
        comparison: i + 1, side, ...(repeat && { repeat }), executionId: row.executionIds?.[side],
      }] : [])));
  run.attempts?.forEach((attempt, i) => {
    if (run.selectedAttempt === i + 1) return;
    for (const first of attempt.comparisons ?? []) {
      if (first.kind !== 'development') continue;
      const caseId = first.caseId ?? first.publicCase?.id ?? first.sample?.id;
      [first, ...(first.repetitions ?? [])].forEach((row, repeat) => {
        const executionId = row.executionIds?.candidate;
        if (row.candidate && executionId && caseId)
          answers.push({ candidate: i + 1, side: 'candidate', caseId, executionId, ...(repeat && { repeat }) });
      });
    }
  });
  const key = (item: OpinionEvidenceRef) => [item.candidate, item.comparison, item.side, item.repeat ?? 0, item.executionId].join('/');
  const evidence = executions.get(comparison)?.ref ?? answers.find(item => key(item) === comparison);

  async function submit() {
    if (pending || missing || !basis.trim() || (comparison && !evidence)) return;
    setPending(true);
    setNotice('');
    const input: UserOpinionInput = {
      basis, audience,
      ...(version && { target: version === 'baseline' ? { kind: 'baseline', side: 'original' } :
        { kind: 'candidate', side: 'candidate', candidate: Number(version) } }),
      ...(target && (correct ? { supersedes: target.id } : { rebuts: target.id })),
      ...(evidence && { evidenceRefs: [evidence] }),
    };
    try {
      const payload = JSON.stringify(input);
      if (retry.current?.payload !== payload) retry.current = { payload, id: operationId() };
      await postJson(runsPath + '/' + encodeURIComponent(run.id) + '/opinions', { ...input, operationId: retry.current.id });
      retry.current = null;
      setBasis('');
      setTargetId('');
      setVersion('');
      setComparison('');
      setShared(false);
      setNotice(t('Your opinion was recorded.', '已记录你的意见。'));
      refresh?.();
    } catch (error) {
      setNotice(problem(error, t('Could not save your opinion. Check the current record.', '未能保存，请核对最新记录。')));
    } finally {
      setPending(false);
    }
  }

  return <details className="customization-goal-details text-sm" id="customization-opinion-editor">
    <summary>{t('Add evidence, object or correct your own opinion', '补证、提出异议或更正自己的意见')}</summary>
    <form className="mt-2 grid gap-2" onSubmit={event => { event.preventDefault(); void submit(); }}>
      <label>{t('Opinion', '意见')}
        <select className="input" value={targetId} onChange={event => { setTargetId(event.target.value); setShared(false); }}>
          <option value="">{t('New observation', '新增补充意见')}</option>
          {run.opinions?.filter(item => !item.withheld &&
            (item.author !== 'user' || !item.supersededBy)).map(item =>
            <option key={item.id} value={item.id}>
              {item.author === 'user' ? t('Correct', '更正') : t('Object to', '反驳')} {item.author} · {item.id} · {item.text}
            </option>)}
        </select>
      </label>
      <label>{t('Version (optional)', '关联版本（可选）')}
        <select className="input" value={version} onChange={event => setVersion(event.target.value)}>
          <option value="">{t('No separate version', '不单独指定版本')}</option>
          <option value="baseline">{t('Starting version', '起始版')}</option>
          {run.attempts?.map((_, i) => <option key={i} value={i + 1}>{t('Candidate', '候选版')} #{i + 1}</option>)}
        </select>
      </label>
      {(answers.length > 0 || executions.size > 0 || !!comparison) && <label>{t('Related answer', '关联答卷')}
        <select className="input" value={comparison} onChange={event => setComparison(event.target.value)}>
          <option value="">{t('No citation', '不引用答卷')}</option>
          {comparison && !evidence && <option disabled value={comparison}>{t('Answer unavailable', '答卷已不可用')}</option>}
          {answers.map(item => <option key={key(item)} value={key(item)}>
            {item.comparison ? '#' + item.comparison : item.caseId} · {item.side === 'original' ? t('Original', '起始版') : t('Candidate', '候选版')}
            {item.candidate && ' #' + item.candidate}
            {item.repeat ? t(' · Repeat ', ' · 复答 ') + item.repeat : t(' · First answer', ' · 首答')}
          </option>)}
          {Array.from(executions, ([id, { label }]) => <option key={id} value={id}>{label}</option>)}
        </select>
      </label>}
      <label>{t('Your statement and evidence', '说明你的意见与依据')}
        <textarea className="input" rows={3} value={basis} required onChange={event => setBasis(event.target.value)} />
      </label>
      {correct || target?.audience === 'private'
        ? <span>{audience === 'private' ? t('Only you', '仅本人') : t('Shared with development and reports', '研发与交付报告可见')}</span>
        : <label><input type="checkbox" checked={shared} onChange={event => setShared(event.target.checked)} />
          {t('Share this text with development and in delivery reports', '允许研发查看此段文字并随交付报告共享')}</label>}
      <span className="text-xs text-muted">{t('Your own report includes private notes. Grades and project selection stay unchanged.',
        '本人下载的报告包含私人意见。判分和项目选用保持不变。')}</span>
      <button className="btn justify-self-start" type="submit" disabled={pending || missing || !basis.trim() || Boolean(comparison && !evidence)}>
        {t('Record opinion', '记录意见')}
      </button>
      {notice && <p role="status">{notice}</p>}
    </form>
  </details>;
}
