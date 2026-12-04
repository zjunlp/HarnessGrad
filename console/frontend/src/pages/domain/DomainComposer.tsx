import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ChangeEvent, FormEvent } from 'react';
import Select from '../../components/Select';
import { ApiError, getJson, postJson } from '../../core/http';
import { navigate, useNavigationGuard } from '../../core/navigation';
import { useDomainText } from './copy';
import type { DomainCopyKey } from './copy';
import { createBody, DraftError, formDefaults, previewProblem, revealDetails, runHref } from './model';
import type { CreateBody, FormDraft, FormTextField, PreviewProblem, RunDetail } from './model';

const formGrid = 'grid gap-3';
const fieldGroup = 'grid min-w-0 gap-3 rounded-lg border border-line px-3 py-2.5';
const legendStyle = 'px-1 text-sm font-semibold';
const hintStyle = 'field__hint';
const fieldLayout = 'grid grid-cols-[repeat(auto-fit,minmax(min(145px,100%),1fr))] gap-3';
const harnessNames = new Map([
  ['loop', 'Loop'], ['codex', 'Codex'], ['opencode', 'OpenCode'], ['deepseek-harness', 'DeepSeek Harness'],
  ['miniswe', 'mini-SWE-agent'], ['openclaw', 'OpenClaw'], ['claude-code', 'Claude Code'],
  ['pi', 'Pi'], ['oh-my-pi', 'Oh My Pi'], ['hermes-agent', 'Hermes Agent'],
]);

const executionFields = [
  { field: 'target', labelKey: 'target', min: 0, max: 100, step: 'any' },
  { field: 'gain', labelKey: 'minimumGain', min: 0, max: 100, step: 'any', required: true },
  { field: 'alpha', labelKey: 'alpha', min: 0.000001, max: 0.5, step: 'any', required: true },
  { field: 'trials', labelKey: 'trials', min: 1, required: true },
  { field: 'request-timeout', labelKey: 'editorTime', min: 1, required: true },
  { field: 'actor-timeout', labelKey: 'actorTime', min: 1, required: true },
  { field: 'verify-timeout', labelKey: 'verifierTime', min: 1, required: true },
] as const;

const importFields = [
  { field: 'train', labelKey: 'trainData' },
  { field: 'validation', labelKey: 'validationData' },
  { field: 'pool', labelKey: 'poolData' },
] as const;
const formKeys = Object.keys(formDefaults) as Array<keyof FormDraft>;

type Pending = { controller: AbortController; stage: 'checking' | 'sending' };

type TextFieldProps = {
  field: FormTextField;
  labelKey: DomainCopyKey;
  value?: string;
  onValue?: (value: string) => void;
  placeholder?: string;
  hint?: { key: DomainCopyKey; text: string };
  rows?: number;
  spellCheck?: boolean;
  min?: number;
  max?: number;
  step?: string;
  required?: boolean;
  invalid?: boolean;
};

function TextField({ field, labelKey, value, onValue, placeholder, hint, rows, spellCheck,
  min, max, step, required, invalid }: TextFieldProps) {
  const { tx } = useDomainText();
  const id = 'domain-' + field;
  const description = [hint && id + '-hint', invalid && 'domain-preview-message'].filter(Boolean).join(' ') || undefined;
  const control = {
    id, value, placeholder, spellCheck, required,
    'aria-invalid': invalid || undefined,
    'aria-describedby': description,
    onChange: (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => onValue?.(event.currentTarget.value),
  };
  return (
    <label className="grid min-w-0 gap-1.5">
      <span className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <span className="text-sm font-medium">{tx(labelKey)}</span>
        {hint && <span className={hintStyle} id={id + '-hint'} data-domain-text={hint.key}>{hint.text}</span>}
      </span>
      {rows ? (
        <textarea className="textarea min-h-12 aria-invalid:border-bad" rows={rows} {...control} />
      ) : (
        <input className="input aria-invalid:border-bad" type={min === undefined ? 'text' : 'number'} {...control} min={min} max={max} step={step} />
      )}
    </label>
  );
}

export default function DomainComposer({ onCreated }: { onCreated: (detail: RunDetail) => void }) {
  const { language, tx } = useDomainText();
  const [form, setForm] = useState<FormDraft>(formDefaults);
  const [harnesses, setHarnesses] = useState<string[] | 'unavailable' | null>(null);
  const [problem, setProblem] = useState<PreviewProblem | null>(null);
  const [status, setStatus] = useState<Pending['stage'] | null>(null);
  const pending = useRef<Pending | null>(null);
  const previewBox = useRef<HTMLDivElement>(null);
  const navigatingAfterSubmission = useRef(false);
  const dirty = formKeys.some((key) => form[key] !== formDefaults[key]);
  const leaveMessage = useCallback(() => navigatingAfterSubmission.current ? null
    : tx(pending.current?.stage === 'sending' ? 'leaveSubmission' : 'leaveDraft'), [tx]);
  useNavigationGuard(dirty || status ? leaveMessage : null);

  useEffect(() => {
    const request = new AbortController();
    getJson<{ harnesses: string[] }>('/api/domain/base-harnesses', { signal: request.signal }).then((result) => {
      if (!request.signal.aborted) setHarnesses(Array.isArray(result?.harnesses) ? result.harnesses : 'unavailable');
    }, () => {
      if (!request.signal.aborted) setHarnesses('unavailable');
    });
    return () => request.abort();
  }, []);
  useEffect(() => () => {
    pending.current?.controller.abort();
    pending.current = null;
  }, []);
  useLayoutEffect(() => {
    if (problem) previewBox.current?.scrollIntoView({ block: 'nearest' });
  }, [problem]);

  function invalidateDraft() {
    setProblem(null);
    if (pending.current?.stage !== 'checking') return;
    pending.current.controller.abort();
    pending.current = null;
    setStatus(null);
  }

  function updateForm<K extends keyof FormDraft>(key: K, value: FormDraft[K]) {
    invalidateDraft();
    setForm((current) => ({ ...current, [key]: value }));
  }

  function showProblem(reason: unknown, body?: CreateBody, checking = false) {
    setProblem(previewProblem(reason, reason instanceof ApiError ? reason : null, body, tx, language, checking));
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending.current) return;
    const submitter = (event.nativeEvent as SubmitEvent).submitter;
    const action = submitter instanceof HTMLButtonElement && submitter.value === 'init' ? 'init' : 'run';
    setProblem(null);
    let body: CreateBody;
    try {
      body = createBody(form, action);
    } catch (reason) {
      showProblem(reason);
      return;
    }
    // Every draft edit aborts this preflight. Submit the same body that passed the check.
    const run: Pending = { controller: new AbortController(), stage: 'checking' };
    pending.current = run;
    setStatus('checking');
    try {
      const result = await postJson<{ ok: boolean }>('/api/domain/preview', body, { signal: run.controller.signal });
      if (pending.current !== run) return;
      if (result?.ok !== true) throw new DraftError('requestFailed');
      run.stage = 'sending';
      setStatus('sending');
      const created = await postJson<RunDetail>('/api/domain', body);
      if (pending.current !== run) return;
      if (typeof created?.id !== 'string') throw new DraftError('requestFailed');
      if (typeof created.stage === 'string') onCreated(created);
      navigatingAfterSubmission.current = true;
      try {
        await navigate(runHref(created.id));
      } finally {
        navigatingAfterSubmission.current = false;
      }
    } catch (reason) {
      if (pending.current === run) showProblem(reason, body, run.stage === 'checking');
    } finally {
      if (pending.current === run) {
        pending.current = null;
        setStatus(null);
      }
    }
  }

  function focusProblem() {
    const target = problem?.target && document.getElementById('domain-' + problem.target);
    if (!target) return;
    revealDetails(target);
    target.focus();
  }

  const fieldProps = (key: FormTextField) => ({
    field: key,
    value: form[key],
    onValue: (value: string) => updateForm(key, value),
    invalid: problem?.target === key,
  });
  const hasImports = importFields.some(({ field }) => form[field].trim() !== '');
  const harnessInvalid = problem?.target === 'harness';
  const baseOptions = Array.isArray(harnesses) ? harnesses : [];
  const baseChoices = (baseOptions.includes(form.harness) ? baseOptions : [form.harness, ...baseOptions])
    .map((name) => ({ value: name, label: harnessNames.get(name) ?? name, disabled: !baseOptions.includes(name) }))
    .sort((a, b) => a.label.localeCompare(b.label, 'en', { sensitivity: 'base' }));
  const canSubmit = !status;

  return (
    <section id="domain-create" className="mx-auto mt-[clamp(20px,8vh,98px)] max-w-[710px] pb-6">
      <header className="mb-4 text-center">
        <h2 className="text-[clamp(21px,3vw,28px)] font-semibold">{tx('composerTitle')}</h2>
      </header>
      <form id="domain-create-form" onSubmit={submit} onInvalidCapture={(event) => {
        const firstInvalid = event.currentTarget.querySelector(':is(input, select, textarea):invalid');
        if (event.target === firstInvalid && firstInvalid instanceof HTMLElement) revealDetails(firstInvalid);
      }}>
        <div className="card grid gap-3.5 rounded-2xl p-[clamp(13px,2vw,20px)]">
          <label className="min-w-0">
            <span className="sr-only">{tx('goal')}</span>
            <textarea className="textarea min-h-26 border-transparent bg-transparent text-[15px] aria-invalid:border-bad"
              id="domain-goal" rows={4} required placeholder={tx('goalExample')} value={form.goal}
              aria-invalid={problem?.target === 'goal' || undefined}
              aria-describedby={problem?.target === 'goal' ? 'domain-preview-message' : undefined}
              onChange={(event) => updateForm('goal', event.currentTarget.value)} />
          </label>
          <div ref={previewBox} className="error grid justify-items-start gap-2" id="domain-preview-error" hidden={!problem}>
            <p id="domain-preview-message" role="alert">{problem?.message}</p>
            <button className="btn" id="domain-preview-field" type="button" hidden={!problem?.target} onClick={focusProblem}>
              {tx('editField')}
            </button>
          </div>
          <div className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
            <details className="group/advanced col-span-full col-start-1 row-start-1 min-w-0" id="domain-advanced">
              <summary className="flex min-h-10 w-fit max-w-[40%] cursor-pointer list-none items-center gap-2 rounded-full px-3 py-1.5 text-sm font-medium text-muted hover:bg-inset hover:text-ink group-open/advanced:bg-inset group-open/advanced:text-ink [&::-webkit-details-marker]:hidden">
                {tx('advanced')}
                <span className="-translate-y-0.5 size-1.5 shrink-0 rotate-45 border-e border-b border-current group-open/advanced:translate-y-0.5 group-open/advanced:rotate-225" aria-hidden="true" />
              </summary>
              <div className={formGrid + ' mt-3 border-t border-line pt-3'}>
                <TextField {...fieldProps('rules')} labelKey="rules" rows={2} placeholder={tx('rulesExample')} />
                <fieldset className={fieldGroup}>
                  <legend className={legendStyle}>{tx('sources')}</legend>
                  <TextField {...fieldProps('sources')} labelKey="sourceLocations" rows={2} spellCheck={false} placeholder={tx('sourceExample')} />
                  <TextField {...fieldProps('source-text')} labelKey="sourceText" rows={2} />
                </fieldset>
                <fieldset className={fieldGroup}>
                  <legend className={legendStyle}>{tx('data')}</legend>
                  <p className={hintStyle}>{tx('dataHint')}</p>
                  <div className={fieldLayout}>
                    {importFields.map(({ field, labelKey }) => (
                      <TextField key={field} {...fieldProps(field)} labelKey={labelKey} rows={2}
                        spellCheck={false} placeholder={tx('datasetExample')} />
                    ))}
                  </div>
                  <div className={fieldLayout}>
                    <TextField {...fieldProps('questions')} labelKey="questionCount" min={hasImports ? 0 : 1} required={hasImports} />
                    <TextField {...fieldProps('fraction')} labelKey="validationShare" min={1} max={99} required={hasImports} />
                  </div>
                  <p className={hintStyle}>{tx(hasImports ? 'questionHint' : 'automaticQuestionHint')}</p>
                  <label className="flex items-center gap-2 text-sm">
                    <input type="checkbox" id="domain-web-research" checked={form.webResearch !== false}
                      onChange={(event) => updateForm('webResearch', event.currentTarget.checked)} />
                    <span>{tx('webResearch')}</span>
                  </label>
                </fieldset>
                <details className="rounded-lg border border-line px-3 py-2.5">
                  <summary className="cursor-pointer text-sm font-semibold">{tx('settings')}</summary>
                  <div className={formGrid + ' mt-3'}>
                    <p className={hintStyle}>{tx('settingsHint')}</p>
                    <label className="flex items-center gap-2 text-sm">
                      <input type="checkbox" id="domain-external" checked={form.external} onChange={(event) => {
                        const external = event.currentTarget.checked;
                        invalidateDraft();
                        setForm((current) => ({ ...current, external, network: external && current.network }));
                      }} />
                      <span>{tx('external')}</span>
                    </label>
                    <label className="flex items-center gap-2 text-sm">
                      <input type="checkbox" id="domain-network" disabled={!form.external} checked={form.network}
                        onChange={(event) => updateForm('network', event.currentTarget.checked)} />
                      <span>{tx('network')}</span>
                    </label>
                    <div className={fieldLayout}>
                      {executionFields.map(({ field, ...options }) => <TextField key={field} {...fieldProps(field)} {...options} />)}
                    </div>
                  </div>
                </details>
                <TextField {...fieldProps('title')} labelKey="runName" hint={{ key: 'runNameHint', text: tx('runNameHint') }} />
                <TextField {...fieldProps('base-dir')} labelKey="baseDir" spellCheck={false} placeholder="/path/to/config-directory" />
                <p className={hintStyle}>{tx('hostHint')}</p>
                <p className={hintStyle}>{tx('modelsHint')}</p>
                <div className="flex flex-wrap items-center justify-end gap-2 border-t border-line pt-3">
                  <p className={hintStyle + ' me-auto'} aria-hidden="true" hidden={!status}>{status && tx(status)}</p>
                  <button className="btn" type="submit" id="domain-init" value="init" disabled={!canSubmit}>{tx('saveRun')}</button>
                  <button className="btn btn--primary" type="submit" id="domain-start-advanced" value="run"
                    disabled={!canSubmit}>{tx('startRun')}</button>
                </div>
              </div>
            </details>
            <div className="col-start-2 row-start-1 flex min-h-10 min-w-0 items-center justify-end gap-2 self-start">
              <p className={hintStyle + ' line-clamp-2 min-w-0 text-end [overflow-wrap:anywhere]'}
                id="domain-create-status" role="status" hidden={!status}>{status && tx(status)}</p>
              <Select id="domain-harness" aria-label={tx('harnessPicker')}
                className="input min-h-10 min-w-0 gap-1.5 rounded-full border-transparent bg-inset px-3 py-0 text-sm font-medium hover:bg-[var(--n-50)] aria-expanded:bg-[var(--n-100)] aria-invalid:border-bad [&_.dropdown-sizer]:hidden"
                aria-invalid={harnessInvalid || undefined}
                aria-describedby={harnessInvalid ? 'domain-preview-message' : undefined}
                aria-busy={harnesses === null || undefined} disabled={!baseOptions.length || status === 'sending'}
                value={form.harness} onValueChange={(value) => updateForm('harness', value)} options={baseChoices} />
              <button className="btn btn--primary size-10 shrink-0 rounded-full p-0" type="submit"
                id="domain-start" value="run" aria-label={tx('startRun')} title={tx('startHint')} disabled={!canSubmit}>
                <span className="text-2xl font-semibold leading-none" aria-hidden="true">↑</span>
              </button>
            </div>
          </div>
          {harnesses !== null && !baseOptions.length && <p className={hintStyle} role="status">{tx('harnessListFailed')}</p>}
        </div>
      </form>
    </section>
  );
}
