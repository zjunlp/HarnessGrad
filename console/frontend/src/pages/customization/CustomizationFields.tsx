import { useRef, useState } from 'react';
import { FieldError } from '../../components/primitives/Feedback';
import { useI18n } from '../../core/preferences';
import type { TaskEnvironmentInfo } from '../../../../../customization/contract';
import { canReviewFiles, hasReferences, updateTask, type Draft, type FileDraft } from './customizationInput';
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

export function CaseFields({ draft, update, busy, remove, autoFocus, fieldReview, validationIndex, required, onTrial, onReading, environments }:
  Props & { fieldReview?: boolean; validationIndex?: number; required?: boolean; environments?: TaskEnvironmentInfo[];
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
  const reviewFiles = validation && canReviewFiles(draft.policy, files, fieldReview);
  const needExpected = !custom && !reviewFiles && !hasReferences(files) && (validation || draft.policy === 'specified' && !draft.checks.length);
  function updateCheck(patch: Partial<Draft['checks'][number]>) {
    update({ checks: draft.checks.map((row, index) => index === validationIndex ? { ...row, ...patch } : row) });
  }
  function updateFiles(files?: FileDraft) {
    (validation ? updateCheck : update)({ files, reuseScoring: false });
  }
  const effectivePurpose = validation ? (check?.purpose ?? draft.validationPurpose) : undefined;
  const showValidationHint = validation && (ordinal === 1 || effectivePurpose !== (draft.checks[0]?.purpose ?? draft.validationPurpose));
  return <section className="customization-fields" aria-labelledby={questionId + '-label'}>
    <div className="flex flex-wrap items-center gap-2">
      <label className="field__label" id={questionId + '-label'} htmlFor={questionId}>
        {validation ? t('Additional case input', '附带材料输入') + label : t('Test input', '试用输入')}
      </label>
      {validation && <select
        id={'customization-validation-purpose' + suffix}
        aria-label={t('Material purpose', '材料用途') + label}
        className="input w-fit text-xs"
        disabled={busy}
        value={effectivePurpose}
        onChange={event => updateCheck({ purpose: event.currentTarget.value as Draft['validationPurpose'] })}
      >
        <option value="user_only">{t('User verification only (default)', '仅供用户核验（默认）')}</option>
        <option value="development">{t('Shared for development', '研发共享材料')}</option>
      </select>}
      {remove && <Remove onClick={remove} disabled={busy} label={validation
        ? t('Remove check', '移除该条材料') + label : t('Remove test input', '移除试用输入')} />}
    </div>
    {(showValidationHint || (!validation && ordinal === 1)) && <p className="field__hint" id={questionId + '-hint'}>
      {validation
        ? effectivePurpose === 'development'
          ? t('Shared with both the lead agent and acceptance agent during development (originals, runs, and counterexamples can be discussed directly). The answering model cannot see expected results.',
            '研发共享材料：主 Agent 与验收 Agent 均可直接查阅原题、执行记录与反例。答题模型看不到预期结果。')
          : t('Strictly isolated for your verification on the fixed version — neither the lead agent nor general acceptance can read these inputs or results unless you explicitly share chosen items later. The answering model cannot see expected results.',
            '仅供用户核验：仅在固定版本上单独执行，结果只交给有权用户；研发、普通验收与交付包均不可读取，除非后续由你手动选定个别条目显式分享。答题模型看不到预期结果。')
        : draft.policy === 'repair' ? t('Enter the failing task. You can also add a different case that used to pass to check for regressions.',
          '填写出错的任务。也可另加一条原先通过的验收题，检查有无退步。')
        : files ? t('Describe the task and what to return. The answering model cannot see expected results or grading rules.',
          '请说明任务和交付要求。预期内容与判定规则对答题模型保密。')
        : required ? t('Both versions get this input. The example can be used for development. Components stay fixed.',
          '试用题可用于定制。两版收到同一条输入，本次不改组件。')
          : t('The customization agent sees this example and expected result. Leave the input blank to generate one.',
            '定制 Agent 能看到试用题和预期结果。留空时自动出题。')}
    </p>}
    <textarea id={questionId} className="customization-trial textarea bg-inset text-sm" rows={3}
      aria-describedby={validation ? (showValidationHint ? questionId + '-hint' : 'customization-validation-prompt-hint') : 'customization-trial-hint'}
      required={required || validation || !!files || draft.policy === 'repair'} autoFocus={autoFocus}
      autoComplete="off" readOnly={busy} value={check?.prompt ?? draft.trial}
      onChange={event => validation ? updateCheck({ prompt: event.currentTarget.value, reuseScoring: false }) : onTrial?.(event.currentTarget.value)}
      placeholder={validation
        ? effectivePurpose === 'development'
          ? t('Add a development case or counterexample', '填写一条研发共享用例或反例')
          : t('An input reserved for your private verification', '填写一条仅供用户单独核验的任务')
        : t('Paste a task you would normally give the agent', '粘贴一条平时会交给 Agent 的任务')} />
    <TaskEnvironmentField id={questionId + '-environment'} busy={busy} environments={environments} value={files?.environment}
      onChange={environment => updateFiles(updateTask(files, { environment }))} />
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <FileFields id={questionId} busy={busy} files={files} onReading={onReading} onChange={updateFiles} />
      {reviewFiles && !custom && !hasReferences(files) && !expected.trim() && <p className="field__hint">
      {t('Only the file list will be checked automatically. The independent reviewer can examine the contents.',
        '系统只核对交付清单，验收 Agent 可以另行核对文件内容')}
    </p>}
    <TaskServiceFields id={questionId + '-service'} busy={busy} service={files?.service}
        onChange={service => updateFiles(updateTask(files, { service }))} />
    </div>
    <ReplyField id={questionId} busy={busy} files={files} onChange={updateFiles} />
    {(files?.reply !== 'forbidden' || !!expected) && <>
      <div className="mt-1 flex flex-wrap items-center justify-between gap-1.5">
        <label htmlFor={answerId} className="field__label">{files ? needExpected
          ? t('Expected answer text', '预期答复正文') : t('Expected answer text (optional)', '预期答复正文（选填）')
          : custom ? t('Expected result (optional)', '预期结果（选填）')
          : validation ? t('Expected result for validation', '验收预期结果') + label
          : draft.policy === 'specified' && !draft.checks.length
            ? t('Expected result (or add a private check)', '试用预期结果（也可另加验收题）')
            : t('Expected result (optional)', '试用预期结果（选填）')}</label>
        <label className="inline-flex items-center gap-1.5 text-xs text-muted">
          <input type="checkbox" id={validation ? 'customization-validation-exact' + suffix : 'customization-exact'}
            disabled={busy || custom || !expected.trim()} checked={exact}
            onChange={event => (validation ? updateCheck : update)({ exact: event.currentTarget.checked })} />
          {t('Exact match', '完全匹配')}
        </label>
      </div>
      <textarea className="textarea text-sm" id={answerId} rows={2} value={expected} readOnly={busy}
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
          busy={busy} onReading={onReading} onChange={value => (validation ? updateCheck : update)({
            scoring: value, ...(value.trim() && { exact: false }),
          })} />}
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
