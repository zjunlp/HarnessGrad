import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { FieldError, Tooltip } from '../../components/primitives/Feedback';
import Select from '../../components/primitives/Select';
import { ApiError, postJson } from '../../core/http';
import { navigate, useNavigationGuard } from '../../core/navigation';
import { useI18n } from '../../core/preferences';
import { useResource } from '../../core/resources';
import DomainAdvancedDialog, { advancedFieldProblem, changedAdvancedFields, formKeys } from './DomainAdvancedDialog';
import { DomainModelSettingsButton } from './DomainModelSettingsButton';
import GoalField from './GoalField';
import { useDomainText } from './copy';
import {
  createBody, DOMAIN_BASE_HARNESS, DraftError, formDefaults, previewProblem, runHref, validateAdvancedDraft,
} from './model';
import type { CreateBody, DomainHarnessCatalogue, DomainPreview, FormDraft, PreviewProblem, RunDetail } from './model';

const individuallySummarized = new Set<keyof FormDraft>(['sources', 'source-text', 'fraction', 'target']);
const requirementId = 'domain-start-requirement';
type Pending = { controller: AbortController; stage: 'checking' | 'sending' };

export default function DomainComposer({ onCreated }: { onCreated: (detail: RunDetail) => void }) {
  const { language, tx } = useDomainText();
  const { t } = useI18n();
  const [form, setForm] = useState<FormDraft>(formDefaults);
  const [chosenVersion, setChosenVersion] = useState<string | null>(null);
  const catalogue = useResource<DomainHarnessCatalogue>('/api/domain/base-harnesses');
  const installations = catalogue.data?.installations?.[DOMAIN_BASE_HARNESS]?.modes.fixed;
  const versions = installations ?? [];
  const defaultVersion = versions.find(version => version.verified)?.version;
  const selectedVersion = versions.find(version => version.version === (chosenVersion ?? defaultVersion))?.version;
  const harnessMessage = !catalogue.loading && versions.length === 0
    ? tx(installations ? 'noHarnessVersions' : 'harnessListFailed') : null;
  const differentAdapters = new Set(versions.map(version => version.adapter_version).filter(Boolean)).size > 1;
  const versionOptions = versions.map(version => ({
    value: version.version,
    label: `Codex ${version.version}`,
    detail: [differentAdapters && version.adapter_version && `${tx('adapter')} ${version.adapter_version}`,
      !version.verified && tx('harnessUnverified')].filter(Boolean).join(', ') || undefined,
  }));
  const withVersionPicker = versions.length > 1 || (versions.length === 1 && (!versions[0].verified || !selectedVersion));
  const [problem, setProblem] = useState<PreviewProblem | null>(null);
  const [advancedProblem, setAdvancedProblem] = useState<PreviewProblem | null>(null);
  const [status, setStatus] = useState<Pending['stage'] | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const pending = useRef<Pending | null>(null);
  const formElement = useRef<HTMLFormElement>(null);
  const startButton = useRef<HTMLButtonElement>(null);
  const goalInput = useRef<HTMLElement | null>(null);
  const previewBox = useRef<HTMLDivElement>(null);
  const navigatingAfterSubmission = useRef(false);
  const dirty = chosenVersion !== null || formKeys.some((key) => form[key] !== formDefaults[key]);
  const leaveMessage = useCallback(() => navigatingAfterSubmission.current ? null
    : tx(pending.current?.stage === 'sending' ? 'leaveSubmission' : 'leaveDraft'), [tx]);
  useNavigationGuard(dirty || status ? leaveMessage : null);

  useEffect(() => () => {
    pending.current?.controller.abort();
    pending.current = null;
  }, []);
  useLayoutEffect(() => {
    if (!problem) return;
    if (!problem.target || problem.target === 'harness') {
      previewBox.current?.scrollIntoView({ block: 'nearest' });
      return;
    }
    const control = problem.target === 'goal' ? goalInput.current
      : advancedOpen ? document.getElementById('domain-' + problem.target) : null;
    control?.focus();
  }, [problem, advancedOpen]);

  function invalidateDraft() {
    setProblem(null);
    if (pending.current?.stage !== 'checking') return;
    pending.current.controller.abort();
    pending.current = null;
    setStatus(null);
  }

  function currentAdvancedProblem() {
    const fieldIssue = formElement.current && advancedFieldProblem(formElement.current, tx);
    if (fieldIssue) return fieldIssue;
    const draftIssue = validateAdvancedDraft(form);
    if (draftIssue) return previewProblem(draftIssue, null, tx, language);
    return problem?.target && problem.target !== 'goal' && problem.target !== 'harness' ? problem : null;
  }

  function closeAdvanced() {
    setAdvancedProblem(currentAdvancedProblem());
    setAdvancedOpen(false);
  }

  function completeAdvanced() {
    const issue = currentAdvancedProblem();
    if (issue) {
      revealProblem({ ...issue });
      return;
    }
    closeAdvanced();
  }

  function updateForm(patch: Partial<FormDraft>) {
    invalidateDraft();
    setForm((current) => ({ ...current, ...patch }));
  }

  function selectVersion(version: string) {
    invalidateDraft();
    setChosenVersion(version === defaultVersion ? null : version);
  }

  function revealProblem(issue: PreviewProblem) {
    setProblem(issue);
    if (issue.target && issue.target !== 'goal' && issue.target !== 'harness') setAdvancedOpen(true);
  }

  function showProblem(reason: unknown) {
    revealProblem(previewProblem(reason, reason instanceof ApiError ? reason : null, tx, language));
  }

  function submitFromGoal() {
    const button = startButton.current;
    if (button && !button.disabled) button.form?.requestSubmit(button);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending.current || advancedOpen || !form.goal.trim() || !selectedVersion) return;
    setProblem(null);
    const issue = advancedFieldProblem(event.currentTarget, tx);
    if (issue) {
      revealProblem(issue);
      return;
    }
    let body: CreateBody;
    try {
      body = createBody(form, selectedVersion);
    } catch (reason) {
      showProblem(reason);
      return;
    }
    const run: Pending = { controller: new AbortController(), stage: 'checking' };
    pending.current = run;
    setStatus('checking');
    try {
      const result = await postJson<DomainPreview>(
        '/api/domain/preview', body, { signal: run.controller.signal });
      if (pending.current !== run) return;
      if (result?.ok !== true) throw new DraftError('requestFailed');
      const installation = result.installation;
      if (!installation || installation.version !== body.harness_version || !/^[a-f0-9]{64}$/.test(installation.sha256)) {
        throw new DraftError('harnessInstallationChanged', 'harness_version');
      }
      run.stage = 'sending';
      setStatus('sending');
      const created = await postJson<RunDetail>('/api/domain', { ...body, installation_sha256: installation.sha256 });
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
      if (pending.current === run) showProblem(reason);
    } finally {
      if (pending.current === run) {
        pending.current = null;
        setStatus(null);
      }
    }
  }

  const goalEmpty = !form.goal.trim();
  const startRequirement = !selectedVersion ? harnessMessage ?? tx('selectHarnessVersion')
    : goalEmpty ? tx('goalEmpty') : undefined;
  const goalInvalid = problem?.target === 'goal';
  const globalProblem = problem && (!problem.target || problem.target === 'harness');
  const advancedChanges = changedAdvancedFields(form);
  const otherChanges = advancedChanges.filter(key => !individuallySummarized.has(key)).length;
  const referencesChanged = advancedChanges.includes('sources') || advancedChanges.includes('source-text');
  const references = form.sources.split(/\r?\n/).filter(line => line.trim()).length + Number(Boolean(form['source-text'].trim()));
  const summaries = [
    referencesChanged ? tx('sourceSummary').replace('{count}', String(references)) : null,
    advancedChanges.includes('fraction') ? tx('validationSummary').replace('{value}', form.fraction) : null,
    advancedChanges.includes('target') ? tx('targetSummary').replace('{value}', form.target) : null,
    otherChanges ? t(`+${otherChanges} adjusted`, `+${otherChanges} 项参数已调整`) : null,
  ].filter(Boolean);

  return (
    <section id="domain-create" className="m-auto w-full max-w-[710px]">
      <h2 className="mb-5 text-center text-2xl font-semibold tracking-tight text-ink">{tx('composerHeading')}</h2>
      <form id="domain-create-form" ref={formElement} noValidate onSubmit={submit}>
        <div data-invalid={goalInvalid || undefined}
          className="card grid gap-3 rounded-2xl p-[clamp(13px,2vw,20px)] transition-[border-color,box-shadow] duration-150 focus-within:border-accent focus-within:shadow-[0_0_0_3px_var(--accent-soft)] data-[invalid=true]:border-[var(--bad-line)] data-[invalid=true]:focus-within:border-bad data-[invalid=true]:focus-within:shadow-[0_0_0_3px_var(--bad-soft)] motion-reduce:transition-none">
          <GoalField inputRef={goalInput} label={tx('goal')} placeholder={tx('goalExample')} value={form.goal}
            describedBy={startRequirement && (selectedVersion || !withVersionPicker) ? requirementId : undefined}
            invalid={goalInvalid} onChange={goal => updateForm({ goal })} onSubmit={submitFromGoal} />
          {startRequirement && <span id={requirementId} hidden>{startRequirement}</span>}
          {goalInvalid && <FieldError id="domain-goal-error">{problem.message}</FieldError>}
          <div ref={previewBox} className="error grid gap-2" id="domain-preview-error" hidden={!globalProblem}>
            <p id="domain-preview-message" role="alert">{globalProblem ? problem.message : ''}</p>
            {globalProblem && problem.modelSettings && <DomainModelSettingsButton destination={problem.modelSettings} />}
          </div>
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <button type="button" id="domain-advanced-button" aria-haspopup="dialog" aria-controls="domain-advanced"
                aria-expanded={advancedOpen} aria-describedby={advancedProblem && !advancedOpen ? 'domain-advanced-error' : undefined}
                onClick={() => {
                  if (advancedProblem) setProblem(advancedProblem);
                  setAdvancedOpen(true);
                }}
                className="btn btn--ghost gap-1.5 rounded-full text-sm text-muted hover:text-ink">
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3"
                  strokeLinecap="round" aria-hidden="true" focusable="false">
                  <path d="M2.5 5h3m3 0h5m-11 6h5m3 0h3M5.5 3.5v3m5 3v3" />
                </svg>
                {tx('advanced')}
              </button>
              {advancedProblem && !advancedOpen && <p id="domain-advanced-error" role="status" className="text-xs text-bad">
                {advancedProblem.message}
              </p>}
              {summaries.length > 0 && <ul className="flex flex-wrap gap-1.5 text-xs text-muted">
                {summaries.map(summary => <li key={summary} className="rounded-full bg-inset px-2 py-0.5">{summary}</li>)}
              </ul>}
            </div>
            <div className="ms-auto flex min-w-0 items-center justify-end gap-2">
              <p className="field__hint min-w-0 text-end [overflow-wrap:anywhere]"
                id="domain-create-status" role="status" hidden={!status}>{status && tx(status)}</p>
              {withVersionPicker ? <Select id="domain-harness" aria-label={tx('harnessVersion')}
                aria-describedby={!selectedVersion && startRequirement ? requirementId : undefined}
                className="btn btn--ghost min-h-9 shrink-0 rounded-full px-2 text-sm font-medium text-muted hover:text-ink"
                value={selectedVersion ?? ''} onValueChange={selectVersion} disabled={status === 'sending'} detailsInMenu
                options={selectedVersion ? versionOptions : [{ value: '', label: tx('selectHarnessVersion'), disabled: true }, ...versionOptions]} />
                : <span id="domain-harness" data-value={DOMAIN_BASE_HARNESS} className="shrink-0 px-1.5 text-sm font-medium text-muted">
                  <span className="sr-only">{tx('harness')} </span>Codex{selectedVersion && ` ${selectedVersion}`}
                </span>}
              <Tooltip align="end" description={status ? tx(status) : startRequirement ?? tx('startRun') + ' (Ctrl/⌘ + Enter)'}>
                <button ref={startButton} className="btn btn--primary size-10 rounded-full p-0 disabled:pointer-events-none disabled:border-transparent disabled:bg-accent-soft disabled:text-muted disabled:opacity-100"
                  type="submit" id="domain-start" aria-label={tx('startRun')}
                  aria-keyshortcuts={status || startRequirement ? undefined : 'Control+Enter Meta+Enter'}
                  disabled={Boolean(status || startRequirement)}>
                  <svg viewBox="0 0 20 20" width="20" height="20" fill="none" aria-hidden="true" focusable="false">
                    <path d="M10 15.2V4.8m-4.75 4.75L10 4.8l4.75 4.75" stroke="currentColor" strokeWidth="2.35"
                      strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                </button>
              </Tooltip>
            </div>
          </div>
          {harnessMessage && <p className="field__hint" role="status">{harnessMessage}</p>}
        </div>
        <DomainAdvancedDialog open={advancedOpen} form={form} changedFields={advancedChanges}
          onChange={updateForm} onClose={closeAdvanced} onDone={completeAdvanced} problem={problem} selectedVersion={selectedVersion}
          catalogueLoading={catalogue.loading} harnessUnavailable={Boolean(harnessMessage)} />
      </form>
    </section>
  );
}
