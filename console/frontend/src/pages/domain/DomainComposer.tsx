import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ChangeEvent, FormEvent } from 'react';
import Select from '../../components/Select';
import { ApiError, getJson, postJson } from '../../core/http';
import { navigate, useNavigationGuard } from '../../core/navigation';
import { useDomainText } from './copy';
import type { DomainCopyKey } from './copy';
import { createBody, DraftError, formDefaults, previewProblem, revealDetails, runHref, serializeForm } from './model';
import type { CreateBody, DomainMode, FormDraft, FormTextField, PreviewProblem, RunDetail } from './model';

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

type DraftKind = 'new' | 'generated' | 'edited' | 'imported';
type JsonDraft = { kind: DraftKind; text: string };
const originLabels: Partial<Record<DraftKind, DomainCopyKey>> = {
  generated: 'generatedDraft', edited: 'editedDraft', imported: 'importedDraft',
};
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
  const [mode, setMode] = useState<DomainMode>('form');
  const [draft, setDraft] = useState<JsonDraft>({ kind: 'new', text: '' });
  const [problem, setProblem] = useState<PreviewProblem | null>(null);
  const [error, setError] = useState('');
  const [status, setStatus] = useState<Pending['stage'] | null>(null);
  const [importing, setImporting] = useState(false);
  const pending = useRef<Pending | null>(null);
  const fileRead = useRef<File | null>(null);
  const goal = useRef<HTMLTextAreaElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const previewBox = useRef<HTMLDivElement>(null);
  const requestError = useRef<HTMLParagraphElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const focusMode = useRef(false);
  const navigatingAfterSubmission = useRef(false);
  const dirty = draft.kind === 'edited' || draft.kind === 'imported'
    || formKeys.some((key) => form[key] !== formDefaults[key]);
  const approveLeave = useCallback(() => navigatingAfterSubmission.current
    || window.confirm(tx(pending.current?.stage === 'sending' ? 'leaveSubmission' : 'leaveDraft')), [tx]);
  useNavigationGuard(dirty || Boolean(status) || importing ? approveLeave : null);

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
    fileRead.current = null;
  }, []);
  useLayoutEffect(() => {
    if (!focusMode.current) return;
    focusMode.current = false;
    (mode === 'form' ? goal : editor).current?.focus();
  }, [mode]);
  useLayoutEffect(() => {
    if (problem) previewBox.current?.scrollIntoView({ block: 'nearest' });
  }, [problem]);
  useLayoutEffect(() => {
    if (error) requestError.current?.scrollIntoView({ block: 'nearest' });
  }, [error]);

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

  function updateJSON(text: string, kind: DraftKind) {
    fileRead.current = null;
    setImporting(false);
    setDraft({ text, kind });
    invalidateDraft();
  }

  function regenerateJSON() {
    try {
      updateJSON(JSON.stringify(serializeForm(form), null, 2), 'generated');
      setError('');
      return true;
    } catch (reason) {
      setError(tx(reason instanceof DraftError ? reason.copyKey : 'requestFailed'));
      return false;
    }
  }

  function changeMode(next: DomainMode) {
    if (next === 'json' && !fileRead.current && (draft.kind === 'new' || draft.kind === 'generated') && !regenerateJSON()) return;
    invalidateDraft();
    focusMode.current = true;
    setMode(next);
  }

  async function loadFile(event: ChangeEvent<HTMLInputElement>) {
    const picker = event.currentTarget;
    const file = picker.files?.[0];
    if (!file) return;
    picker.value = '';
    invalidateDraft();
    setError('');
    fileRead.current = file;
    setImporting(true);
    try {
      if (file.size > 1024 * 1024) throw new DraftError('largeJSON');
      const text = await file.text();
      if (fileRead.current === file) updateJSON(text, 'imported');
    } catch (reason) {
      if (fileRead.current === file) setError(tx(reason instanceof DraftError ? reason.copyKey : 'requestFailed'));
    } finally {
      if (fileRead.current === file) {
        fileRead.current = null;
        setImporting(false);
      }
    }
  }

  function showProblem(reason: unknown, body?: CreateBody, checking = false) {
    setProblem(previewProblem(reason, reason instanceof ApiError ? reason : null, mode, body, tx, language, checking));
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending.current || (mode === 'json' && fileRead.current)) return;
    const submitter = (event.nativeEvent as SubmitEvent).submitter;
    const action = submitter instanceof HTMLButtonElement && submitter.value === 'init' ? 'init' : 'run';
    setError('');
    setProblem(null);
    let body: CreateBody;
    try {
      body = createBody(form, mode, draft.text, action, draft.kind === 'generated' ? form.harness : undefined);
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
        navigate(runHref(created.id));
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

  function replaceJSON() {
    if (regenerateJSON()) editor.current?.focus({ preventScroll: true });
  }

  const fieldProps = (key: FormTextField) => ({
    field: key,
    value: form[key],
    onValue: (value: string) => updateForm(key, value),
    invalid: problem?.target === key,
  });
  const jsonMode = mode === 'json';
  const jsonInvalid = problem?.target === 'config-json';
  const harnessInvalid = problem?.target === 'harness';
  const baseOptions = Array.isArray(harnesses) ? harnesses : [];
  const baseChoices = (baseOptions.includes(form.harness) ? baseOptions : [form.harness, ...baseOptions])
    .map((name) => ({ value: name, label: harnessNames.get(name) ?? name, disabled: !baseOptions.includes(name) }))
    .sort((a, b) => a.label.localeCompare(b.label, 'en', { sensitivity: 'base' }));
  const canSubmit = !status && !(jsonMode && importing);
  const draftLabel = originLabels[draft.kind];

  return (
    <section id="domain-create" className="mx-auto mt-[clamp(20px,8vh,98px)] max-w-[710px] pb-6">
      <header className="mb-4 text-center">
        <h2 className="text-[clamp(21px,3vw,28px)] font-semibold">{tx('composerTitle')}</h2>
      </header>
      <p className="error mb-3" ref={requestError} id="domain-request-error" role="alert" hidden={!error}>{error}</p>
      <form id="domain-create-form" onSubmit={submit} onInvalidCapture={(event) => {
        if (event.target instanceof HTMLElement) revealDetails(event.target);
      }}>
        <div className="card grid gap-3.5 rounded-2xl p-[clamp(13px,2vw,20px)]">
          <fieldset id="domain-composer-fields" className={formGrid + ' min-w-0'} hidden={jsonMode} disabled={jsonMode}>
            <label>
              <span className="sr-only">{tx('goal')}</span>
              <textarea ref={goal} className="textarea min-h-26 border-transparent bg-transparent text-[15px] aria-invalid:border-bad"
                id="domain-goal" rows={4} required placeholder={tx('goalExample')} value={form.goal}
                aria-invalid={problem?.target === 'goal' || undefined}
                aria-describedby={problem?.target === 'goal' ? 'domain-preview-message' : undefined}
                onChange={(event) => updateForm('goal', event.currentTarget.value)} />
            </label>
          </fieldset>
          <fieldset id="domain-json-fields" className={formGrid + ' min-w-0'} hidden={!jsonMode} disabled={!jsonMode}>
            <div className="flex flex-wrap gap-2">
              <button className="btn" type="button" id="domain-show-form" onClick={() => changeMode('form')}>{tx('formMode')}</button>
              <button className="btn" type="button" id="domain-regenerate-json" onClick={() => {
                if (draft.kind === 'new' || draft.kind === 'generated') replaceJSON();
                else if (dialog.current) {
                  dialog.current.returnValue = '';
                  dialog.current.showModal();
                }
              }}>{tx('regenerateJSON')}</button>
            </div>
            <label className="grid min-w-0 gap-1.5">
              <span className="text-sm font-medium">{tx('fullJson')}</span>
              <textarea ref={editor} className="textarea font-mono aria-invalid:border-bad" id="domain-config-json" rows={12} required
                spellCheck={false} value={draft.text} onChange={(event) => updateJSON(event.currentTarget.value, 'edited')}
                aria-invalid={jsonInvalid || undefined}
                aria-describedby={'domain-json-hint domain-json-origin' + (jsonInvalid ? ' domain-preview-message' : '')} />
            </label>
            <p className={hintStyle} id="domain-json-origin" role="status">{draftLabel && tx(draftLabel)}</p>
            <label className="grid min-w-0 gap-1.5">
              <span className="text-sm font-medium">{tx('loadJson')}</span>
              <input className="input" id="domain-config-file" type="file" accept=".json,application/json" onChange={loadFile} />
            </label>
            <p className={hintStyle} id="domain-json-hint">{tx('jsonHint')}</p>
          </fieldset>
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
                <div id="domain-json-switch" hidden={jsonMode}>
                  <button className="btn" type="button" id="domain-show-json" onClick={() => changeMode('json')}>{tx('jsonMode')}</button>
                </div>
                <fieldset id="domain-basic-fields" className={formGrid + ' min-w-0'} hidden={jsonMode} disabled={jsonMode}>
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
                      <TextField {...fieldProps('questions')} labelKey="questionCount" min={0} required />
                      <TextField {...fieldProps('fraction')} labelKey="validationShare" min={1} max={99} required />
                    </div>
                    <p className={hintStyle}>{tx('questionHint')}</p>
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
                </fieldset>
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
              {!jsonMode && (
                <Select id="domain-harness" aria-label={tx('harnessPicker')}
                  className="input min-h-10 min-w-0 gap-1.5 rounded-full border-transparent bg-inset px-3 py-0 text-sm font-medium hover:bg-[var(--n-50)] aria-expanded:bg-[var(--n-100)] aria-invalid:border-bad [&_.dropdown-sizer]:hidden"
                  aria-invalid={harnessInvalid || undefined}
                  aria-describedby={harnessInvalid ? 'domain-preview-message' : undefined}
                  aria-busy={harnesses === null || undefined} disabled={!baseOptions.length || status === 'sending'}
                  value={form.harness} onValueChange={(value) => updateForm('harness', value)} options={baseChoices} />
              )}
              <button className="btn btn--primary size-10 shrink-0 rounded-full p-0" type="submit"
                id="domain-start" value="run" aria-label={tx('startRun')} title={tx('startHint')} disabled={!canSubmit}>
                <span className="text-2xl font-semibold leading-none" aria-hidden="true">↑</span>
              </button>
            </div>
          </div>
          {!jsonMode && harnesses !== null && !baseOptions.length && <p className={hintStyle} role="status">{tx('harnessListFailed')}</p>}
        </div>
      </form>
      <dialog ref={dialog} id="domain-regenerate-dialog" aria-labelledby="domain-regenerate-heading"
        className="dialog max-w-[460px]"
        onClose={() => { if (dialog.current?.returnValue === 'replace') replaceJSON(); }}>
        <form className={formGrid} method="dialog">
          <h2 id="domain-regenerate-heading" className="text-base font-semibold">{tx('replaceJSONTitle')}</h2>
          <p className="text-sm">{tx('replaceJSONDescription')}</p>
          <div className="flex flex-wrap justify-end gap-2">
            <button className="btn" value="cancel" autoFocus>{tx('cancel')}</button>
            <button className="btn btn--primary" value="replace">{tx('regenerateJSON')}</button>
          </div>
        </form>
      </dialog>
    </section>
  );
}
