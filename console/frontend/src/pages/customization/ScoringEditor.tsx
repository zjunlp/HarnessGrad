import { useRef, useState } from 'react';
import { FieldError } from '../../components/primitives/Feedback';
import Select from '../../components/primitives/Select';
import { useI18n } from '../../core/preferences';
import { scoringInput, scoringTemplates } from './scoringInput';

type Props = {
  id: string;
  value: string;
  outputs?: string[];
  busy: boolean;
  onReading: (reading: boolean) => void;
  onChange: (value: string) => void;
};

export function ScoringEditor({ id, value, outputs, busy, onReading, onChange }: Props) {
  const { t } = useI18n();
  const [template, setTemplate] = useState<keyof typeof scoringTemplates>('text');
  const [error, setError] = useState('');
  const picker = useRef<HTMLInputElement>(null);
  const sample = JSON.stringify(scoringTemplates[template], null, 2);
  const issue = value.trim() && scoringInput(value, outputs).issue;
  const message = issue && {
    json: t('Enter valid JSON with finite numbers.', '请填写有效的 JSON，数值需在有限范围内。'),
    jsonExpected: t('For kind=json, enter expected as a string containing the original JSON. Objects and arrays must be quoted.',
      'kind=json 的 expected 请填写 JSON 原文字符串。对象和数组须作为字符串传入。'),
    criteria: t('Each item in criteria needs a unique id, kind and requirement.', 'criteria 至少需要一项，每项须有唯一 id、kind 和 requirement。'),
    expected: t('Set expected on each answer criterion.', '请为每个答复判据填写 expected。'),
    path: t('Use a declared deliverable for path.', 'path 必须对应已声明的交付文件。'),
    script: t('Add the named Python file to scripts.', '请在 scripts 中提供对应的 Python 文件内容。'),
    tests: t('Each entry in tests needs a name and expected outcomes.', 'tests 中每个用例都需要 name 和 expected。'),
    controls: t('Include a pass and a fail test for each Python criterion.', '每个 Python 判据至少需要一个通过和一个未通过的验证用例。'),
  }[issue];

  async function read(file: File) {
    onReading(true);
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
      if (!text.trim() || scoringInput(text, outputs).issue === 'json') throw new Error();
      onChange(text);
      setError('');
    } catch {
      setError(t('Choose a UTF-8 JSON file. The current plan was kept.', '请选择 UTF-8 编码的 JSON 文件。当前评分内容已保留。'));
    } finally {
      onReading(false);
    }
  }

  return <div className="grid min-w-0 gap-2">
    <p className="field__hint" id={id + '-hint'}>
      {t('List criteria and expected results. Use tests to check the grader. Each Python criterion needs a passing and a failing example.',
        '在 criteria 里写判据和预期，用 tests 验证评分方法。每个 Python 判据至少提供一个通过和一个未通过的例子。')}
      {' '}{t('Choose kind from text, bytes, CSV, JSON, model or Python. Use lowercase names.',
        'kind 可选 text、bytes、csv、json、model 或 python。')}
      {' '}{t('For kind=json keep expected as JSON source text, e.g.', 'kind=json 的 expected 使用 JSON 原文字符串，例如')} <code>"expected":"[9007199254740993]"</code>.
      {!!outputs?.length && t(' Set path for a file. Without path, Python checks the task and other methods check the written reply. Neither requiredFiles nor contextFiles checks file contents on its own.',
        ' 文件判项请填写 path。省略时 Python 核对任务或关系，其他方法核对答复正文。requiredFiles 和 contextFiles 本身不检查文件内容。')}
    </p>
    <div className="flex flex-wrap items-center gap-2">
      <Select className="btn btn--sm" value={template} aria-label={t('Scoring template', '评分模板')} disabled={busy}
        onValueChange={key => setTemplate(key as keyof typeof scoringTemplates)}
        options={[
          { value: 'text', label: t('Text match', '文本匹配') },
          { value: 'python', label: t('Python metric', 'Python 度量') },
        ]} />
      <a className="btn btn--sm btn--ghost text-accent-ink" download={'scoring-' + template + '.json'}
        href={'data:application/json;charset=utf-8,' + encodeURIComponent(sample)}>
        {t('Download template', '下载模板')}
      </a>
      {!value.trim() && <button type="button" disabled={busy} className="btn btn--sm"
        onClick={() => { onChange(sample); setError(''); }}>{t('Use template', '填入模板')}</button>}
      <input hidden type="file" accept=".json,application/json" ref={picker} disabled={busy}
        onChange={event => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = '';
          if (file) void read(file);
        }} />
      <button type="button" disabled={busy} className="btn btn--sm ms-auto" onClick={() => picker.current?.click()}>
        {value.trim() ? t('Replace with JSON file', '用 JSON 文件替换') : t('Import JSON', '导入 JSON')}
      </button>
    </div>
    <label htmlFor={id} className="field__label">{t('Scoring plan (JSON)', '评分方法（JSON）')}</label>
    <textarea id={id} className="textarea bg-inset font-mono text-xs" rows={value.trim() ? 10 : 3}
      spellCheck={false} readOnly={busy} value={value} autoComplete="off" aria-describedby={id + '-hint'}
      aria-invalid={!!message} onChange={e => { onChange(e.currentTarget.value); setError(''); }}
      placeholder={t('Paste JSON or choose a template above.', '粘贴 JSON，或使用上方模板。')} />
    <FieldError>{error || message}</FieldError>
  </div>;
}
