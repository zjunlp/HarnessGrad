import { useRef, useState } from 'react';
import { FieldError } from '../../components/primitives/Feedback';
import { useI18n } from '../../core/preferences';
import type { TaskEnvironmentInfo } from '../../../../../customization/contract';
import { fileCoverage, hasFileReference } from '../../../../../customization/src/file-contract';
import { canDelegateGrading, gradingInput, observation, repairTarget, referenceOnly as isReferenceOnly, updateTask, type Draft, type FileDraft } from './customizationInput';
import { FileFields, ReplyField } from './CustomizationFiles';
import { TaskServiceFields } from './TaskServiceFields';
import { TaskEnvironmentField } from './TaskEnvironment';
import { ScoringEditor } from './ScoringEditor';

type Props = {
  draft: Draft;
  update: (patch: Partial<Draft>) => void;
  busy: boolean;
  remove?: () => void;
  autoFocus?: boolean;
};

function Remove({ onClick, label, disabled }: { onClick: () => void; label: string; disabled: boolean }) {
  const { t } = useI18n();
  return <button type="button" disabled={disabled} aria-label={label} className="btn btn--sm btn--ghost ms-auto text-muted"
    onClick={onClick}>{t('Remove', '移除')}</button>;
}

export function CaseFields({ draft, update, busy, remove, autoFocus, validationIndex, required, onTrial, onReading, environments, compareByDefault }:
  Props & { validationIndex?: number; required?: boolean; compareByDefault?: boolean; environments?: TaskEnvironmentInfo[];
    onTrial?: (value: string) => void; onReading: (value: boolean) => void }) {
  const { t } = useI18n();
  const check = validationIndex === undefined ? undefined : draft.checks[validationIndex];
  const validation = Boolean(check);
  const ordinal = (validationIndex ?? 0) + 1;
  const suffix = ordinal > 1 ? '-' + ordinal : '';
  const label = draft.checks.length > 1 ? ' ' + ordinal : '';
  const questionId = validation ? 'customization-validation-prompt' + suffix : 'customization-trial';
  const answerId = validation ? 'customization-validation-expected' + suffix : 'customization-expected';
  const expected = check?.expected ?? draft.expected;
  const files = check ? check.files : draft.files;
  const exact = check?.exact ?? draft.exact;
  const scoring = check?.scoring ?? draft.scoring;
  const reuseScoring = check?.reuseScoring ?? draft.reuseScoring;
  const custom = reuseScoring || !!scoring.trim();
  const { task, plan, withText, hasBasis } = gradingInput(check ?? draft);
  const referenceOnly = isReferenceOnly(draft, check);
  const repair = repairTarget(draft, check);
  const observe = observation(draft, check, hasBasis);
  const side = repair ? 'both' : (check ? check.side : draft.trialSide) ?? (compareByDefault ? 'both' : 'selected');
  const repeats = check ? check.repeats : draft.trialRepeats;
  const canDelegate = !observe && !referenceOnly && canDelegateGrading(draft.policy, task);
  const mandatory = check ? check.mandatory : draft.trialMandatory;
  const needExpected = !referenceOnly && !custom && !canDelegate && !hasFileReference(task) && !observe && (validation || !!draft.trial.trim());
  const unchecked = task && !reuseScoring && fileCoverage(task,
    [...(plan?.criteria ?? []), ...Object.keys(task.outputs).map(path => ({ path }))]).unchecked.filter(Boolean);
  function updateCheck(patch: Partial<Draft['checks'][number]>) {
    update({ checks: draft.checks.map((row, index) => index === validationIndex ? { ...row, ...patch } : row) });
  }
  function updateGroup(patch: Partial<Draft['checks'][number]>) {
    if (!check?.groupId) return updateCheck(patch);
    update({ checks: draft.checks.map(row => row.groupId === check.groupId ? { ...row, ...patch } : row) });
  }
  function updateFiles(files?: FileDraft) {
    (validation ? updateCheck : update)({ files, reuseScoring: false });
  }
  return <section className="customization-fields" aria-labelledby={questionId + '-label'}>
    <div className="flex flex-wrap items-center gap-2">
      <label className="field__label" id={questionId + '-label'} htmlFor={questionId}>
        {validation ? t('Additional case input', '附带材料输入') + label : t('Test input', '试用输入')}
      </label>
      {!repair && <label className="inline-flex items-center gap-1.5 text-xs">
        {check?.groupId ? t('Group default', '组内默认') : t('Scope', '核验范围')}
        <select className="input w-fit text-xs" disabled={busy}
          value={mandatory === undefined && !(check ? check.groupId : draft.trialId)
            ? 'default' : mandatory === false ? 'optional' : 'required'}
          onChange={event => {
            const choice = event.currentTarget.value;
            const value = choice === 'default' ? undefined : choice === 'required';
            if (check) updateGroup({ mandatory: value });
            else update({ trialMandatory: value });
          }}>
          {!(check ? check.groupId : draft.trialId) && <option value="default">{!check || draft.policy === 'specified'
            ? t('Required by default', '默认必检') : t('For reference by default', '默认仅供查阅')}</option>}
          <option value="required">{t('Required', '必检')}</option>
          <option value="optional">{t('For reference', '仅供查阅')}</option>
        </select>
      </label>}
      {check?.groupId && !repair && <label className="inline-flex items-center gap-1.5 text-xs">
        {t('This case', '本题')}
        <select className="input w-fit text-xs" disabled={busy} value={String(check.caseMandatory ?? '')}
          onChange={event => updateCheck({ caseMandatory: event.currentTarget.value === '' ? undefined : event.currentTarget.value === 'true' })}>
          <option value="">{t('Group default', '随组')}</option>
          <option value="true">{t('Required', '必检')}</option>
          <option value="false">{t('For reference', '仅供查阅')}</option>
        </select>
      </label>}
      {check?.groupId && <span className="text-xs text-muted">
        {check.groupLabel} · <code>{check.groupId}/{check.id}</code>
      </span>}
      {!check && draft.trialId && <label className="inline-flex items-center gap-1.5 text-xs">
        <code>{draft.trialId}</code>
        <input type="checkbox" disabled={busy} checked={draft.resubmitTrial}
          onChange={event => update({ resubmitTrial: event.currentTarget.checked })} />
        {t('Resubmit this trial even if unchanged', '即使内容相同也重新提交主试用')}
      </label>}
      {check?.groupId && draft.checks.find(row => row.groupId === check.groupId) === check &&
        <label className="inline-flex items-center gap-1.5 text-xs">
          <input type="checkbox" disabled={busy} checked={!!check.resubmit}
            onChange={event => updateGroup({ resubmit: event.currentTarget.checked })} />
          {t('Resubmit this group even if unchanged', '即使内容相同也重新提交本组')}
        </label>}
      {remove && <Remove onClick={remove} disabled={busy} label={validation
        ? t('Remove check', '移除该条材料') + label : t('Remove test input', '移除试用输入')} />}
    </div>
    {!referenceOnly && <div className="flex flex-wrap items-center gap-2 text-xs">
      {repair ? <span>{t('Reported failure · Grade both versions', '原故障 · 两版必检判分')}</span> : <>
        <select className="input w-fit text-xs" aria-label={t('Evaluation', '执行方式')} disabled={busy}
          value={observe ? 'observe' : 'grade'} onChange={event => {
            const mode = event.currentTarget.value as Draft['trialMode'];
            if (check) updateCheck({ mode });
            else update({ trialMode: mode });
          }}>
          <option value="grade">{t('Grade', '判分')}</option>
          <option value="observe">{t('Observe only', '只观察')}</option>
        </select>
        <select className="input w-fit text-xs" aria-label={t('Versions to test', '受测版本')} disabled={busy}
          value={side} onChange={event => {
            const side = event.currentTarget.value as Draft['trialSide'];
            if (check) updateCheck({ side });
            else update({ trialSide: side });
          }}>
          <option value="selected">{t('Selected version', '锁定版')}</option>
          <option value="original">{t('Starting version', '起始版')}</option>
          <option value="candidate">{t('Candidate', '候选版')}</option>
          <option value="both">{t('Both versions', '两版')}</option>
        </select>
      </>}
      <label className="inline-flex items-center gap-1.5">
        {t('Extra answers per version', '每版额外复答次数')}
        <input type="number" min={0} step={1} className="input w-20" disabled={busy}
          value={repeats || ''} placeholder="0" onChange={event => {
            const repeats = Number(event.currentTarget.value);
            if (check) updateCheck({ repeats });
            else update({ trialRepeats: repeats });
          }} />
      </label>
    </div>}
    {ordinal === 1 && <p className="field__hint" id={questionId + '-hint'}>
      {validation
        ? t('The lead and acceptance agents can review these cases, executions and counterexamples during development. The answering model cannot see expected results.',
          '研发期间，主 Agent 与验收 Agent 均可直接查阅原题、执行记录与反例。答题模型看不到预期结果。')
        : repair ? t('Enter the failing task. You can also add a different case that used to pass to check for regressions.',
          '填写出错的任务。也可另加一条原先通过的验收题，检查有无退步。')
        : files ? t('Describe the task and what to return. The answering model cannot see expected results or grading rules.',
          '请说明任务和交付要求。预期内容与判定规则对答题模型保密。')
        : required ? t('The example can be used for development. Components stay fixed.',
          '试用题可用于定制，本次不改组件。')
          : t('The customization agent sees this example and expected result.',
            '定制 Agent 能看到试用题和预期结果。')}
    </p>}
    <textarea id={questionId} className="customization-trial textarea bg-inset text-sm" rows={3}
      aria-describedby={validation ? 'customization-validation-prompt-hint' : 'customization-trial-hint'}
      required={required || validation || !!files || repair} autoFocus={autoFocus}
      autoComplete="off" readOnly={busy} value={check?.prompt ?? draft.trial}
      onChange={event => validation ? updateCheck({ prompt: event.currentTarget.value, reuseScoring: false }) : onTrial?.(event.currentTarget.value)}
      placeholder={validation
        ? t('Add a development case or counterexample', '填写一条研发共享用例或反例')
        : t('Paste a task you would normally give the agent', '粘贴一条平时会交给 Agent 的任务')} />
    <TaskEnvironmentField id={questionId + '-environment'} busy={busy} environments={environments} value={files?.environment}
      onChange={environment => updateFiles(updateTask(files, { environment, environmentRequirement: undefined }))} />
    {files?.environment && <label className="flex items-start gap-2 text-xs text-muted">
      <input type="checkbox" checked={files.environmentRequirement === 'integrity'} disabled={busy}
        onChange={event => updateFiles({ ...files, environmentRequirement: event.currentTarget.checked ? 'integrity' : undefined })} />
      {t('Include environment integrity as an acceptance requirement.', '将环境完整性本身列为验收要求。')}
    </label>}
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <FileFields id={questionId} busy={busy} files={files} onReading={onReading} onChange={updateFiles} />
      {!observe && !referenceOnly && unchecked && !!unchecked.length && <p className="field__hint">
        {t('File contents lacking criteria', '缺少内容判据的文件')} <code>{unchecked.join(t(', ', '、'))}</code>{t('. ', '。')}
        {t('Add a reference, target the file with path, or mark it if no separate check is needed.',
          '可添加参考、用 path 指明判项，或勾选无需单独检查的文件。')}
      </p>}
      <TaskServiceFields id={questionId + '-service'} busy={busy} service={files?.service}
        onChange={service => updateFiles(updateTask(files, { service }))} />
    </div>
    <ReplyField id={questionId} busy={busy} files={files} onChange={updateFiles} withText={withText} />
    {canDelegate && !hasBasis && !custom && (validation || !!draft.trial.trim()) && <p className="field__hint">
      {t('If you leave the criteria blank, the agent will design checks for the task as entered. Your input and delivery requirements stay fixed.',
        '留空判据时，系统将委托 Agent 根据原题设计检查，保留你填写的题面、输入和交付约定。')}
    </p>}
    {(files?.reply !== 'forbidden' || !!expected || exact) && <>
      <div className="mt-1 flex flex-wrap items-center justify-between gap-1.5">
        <label htmlFor={answerId} className="field__label">{files ? needExpected
          ? t('Expected answer text', '预期答复正文') : t('Expected answer text (optional)', '预期答复正文（选填）')
          : custom || canDelegate || referenceOnly || observe ? t('Expected result (optional)', '预期结果（选填）')
          : validation ? t('Expected result for validation', '验收预期结果') + label
          : draft.policy === 'specified'
            ? t('Expected result for this test input', '本条试用输入的预期结果')
            : t('Expected result (optional)', '试用预期结果（选填）')}</label>
        <label className="inline-flex items-center gap-1.5 text-xs text-muted">
          <input type="checkbox" id={validation ? 'customization-validation-exact' + suffix : 'customization-exact'}
            disabled={busy || (!exact && (custom || !expected.trim()))} checked={exact}
            onChange={event => (validation ? updateCheck : update)({ exact: event.currentTarget.checked })} />
          {t('Exact match', '完全匹配')}
        </label>
      </div>
      <textarea className="textarea text-sm" id={answerId} rows={2} value={expected} readOnly={busy} disabled={custom && !expected}
        required={needExpected} autoComplete="off" onChange={event => {
          const value = event.currentTarget.value;
          (validation ? updateCheck : update)({ expected: value, exact: !!value.trim() && exact, reuseScoring: false });
        }} placeholder={t('Describe what counts as correct, or give the exact text to match.',
          '写下判断标准。需要完全匹配时，填入完整的正确输出。')} />
      {exact && <p className="field__hint">
        {t('Spaces and line breaks must also match.', '空格和换行也需要完全一致。')}
      </p>}
    </>}
    <details className="customization-goal-details min-w-0 text-sm" open={custom || undefined}>
      <summary className="text-accent-ink">{t('Custom scoring', '自定义评分')}
        {custom && <span className="ms-2 text-xs text-muted">{t('In use', '已启用')}</span>}
      </summary>
      <div className="mt-2 grid gap-2 rounded-lg border border-line p-3">
        {reuseScoring ? <p className="field__hint">
          {t('Using the previous scoring plan for this input. Editing the task, expected result, environment, files or service stops reuse.',
            '已沿用此题原有的评分方法。修改题面、预期、环境、文件或服务后将停止沿用。')}
        </p> : <ScoringEditor id={questionId + '-scoring'} value={scoring} outputs={files?.outputs.map(row => row.name)}
          busy={busy} onReading={onReading} onChange={value => (validation ? updateCheck : update)({ scoring: value })} />}
        {custom && <button type="button" className="btn btn--sm btn--ghost justify-self-start text-muted" disabled={busy}
          onClick={() => (validation ? updateCheck : update)({ scoring: '', reuseScoring: false })}>
          {reuseScoring ? t('Stop reusing', '取消沿用') : t('Remove custom scoring', '移除自定义评分')}
        </button>}
      </div>
    </details>
  </section>;
}

export async function readTextFile(file: File, t: (en: string, zh: string) => string) {
  if (!/\.(txt|md|markdown|csv)$/i.test(file.name))
    return { error: t('Choose a TXT, Markdown or CSV file.', '请使用 TXT、Markdown 或 CSV 文件。') };
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
    if (text.includes('\0')) throw new Error();
    if (!text.trim()) return { error: t('The file has no text.', '文件没有文字内容。') };
    return { text };
  } catch {
    return { error: t('Could not read this file as UTF-8. Paste the text instead.', '无法按 UTF-8 读取文件，可以直接粘贴文字。') };
  }
}

export function ReferenceField({ draft, update, busy, remove, autoFocus, onReading }:
  Props & { onReading: (value: boolean) => void }) {
  const { t } = useI18n();
  const picker = useRef<HTMLInputElement>(null);
  const [error, setError] = useState('');
  const [fileName, setFileName] = useState('');

  async function read(file: File) {
    setError('');
    onReading(true);
    const { text, error } = await readTextFile(file, t);
    onReading(false);
    if (text) {
      update({ reference: draft.reference ? draft.reference + '\n\n' + text : text });
      setFileName(file.name);
    } else if (error) setError(error);
  }

  return <section className="customization-fields" aria-labelledby="customization-reference-label">
    <div className="flex flex-wrap items-center gap-2">
      <label className="field__label" id="customization-reference-label" htmlFor="customization-reference">
        {t('Reference for the customization agent', '给定制 Agent 的参考资料')}
      </label>
      <input type="file" hidden id="customization-reference-file" ref={picker} accept=".txt,.md,.markdown,.csv" disabled={busy}
        onChange={event => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = '';
          if (file) void read(file);
        }} />
      <button type="button" className="btn btn--sm" id="customization-choose-file" disabled={busy} onClick={() => picker.current?.click()}>
        {draft.reference ? t('Append a file', '追加文件') : t('Choose a file', '选择文件')}
      </button>
      {remove && <Remove onClick={remove} disabled={busy} label={t('Remove reference', '移除参考资料')} />}
    </div>
    <p className="field__hint" id="customization-reference-hint">
      {t('TXT, Markdown or CSV. The agent can use this material to create components.',
        '支持 TXT、Markdown 和 CSV。定制 Agent 可用这些资料创建组件。')}
    </p>
    <textarea className="textarea bg-inset text-sm" id="customization-reference" rows={4} value={draft.reference}
      readOnly={busy} autoFocus={autoFocus} aria-describedby="customization-reference-hint" onChange={event => {
        update({ reference: event.currentTarget.value });
        setFileName('');
        setError('');
      }} placeholder={t('Paste rules or review the imported text here', '在此粘贴规则，或检查导入的文字')} />
    {fileName && <span role="status" className="field__hint [overflow-wrap:anywhere]">{t('Added ', '已加入 ')}{fileName}</span>}
    <FieldError>{error}</FieldError>
  </section>;
}
