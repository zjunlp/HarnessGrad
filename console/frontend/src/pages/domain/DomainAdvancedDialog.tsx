import { useRef, useState } from 'react';
import type { ChangeEvent, FocusEvent } from 'react';
import { FieldError, FieldLabel } from '../../components/primitives/Feedback';
import { nativeWebSearchStatus } from '../../core/modelCapabilities';
import type { DomainModelReadiness, NativeWebSearchCapability } from '../../core/modelCapabilities';
import { useI18n } from '../../core/preferences';
import { usePollingResource, useResource } from '../../core/resources';
import { closeOnBackdrop, useDialog } from '../../shell/useDialog';
import { useDomainText } from './copy';
import type { DomainCopyKey, DomainText } from './copy';
import { developmentInputMode, DOMAIN_BASE_HARNESS, formDefaults } from './model';
import type { FormDraft, FormTextField, PreviewProblem } from './model';

const fieldGroup = 'grid min-w-0 gap-3';
const fieldLayout = 'grid grid-cols-[repeat(auto-fit,minmax(min(148px,100%),1fr))] gap-3';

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
export const formKeys = Object.keys(formDefaults) as Array<keyof FormDraft>;
const numericParameters = new Set<keyof FormDraft>([
  'questions', 'fraction', ...executionFields.map(({ field }) => field),
]);
const { goal: _goalDefault, ...advancedDefaults } = formDefaults;

function differsFromDefault(draft: FormDraft, key: keyof FormDraft) {
  const value = draft[key];
  const initialValue = formDefaults[key];
  if (typeof value !== 'string' || typeof initialValue !== 'string') return value !== initialValue;
  const trimmed = value.trim();
  return numericParameters.has(key) && trimmed && initialValue
    ? Number(trimmed) !== Number(initialValue)
    : trimmed !== initialValue;
}

const pluginBlockers = {
  network: 'pluginBlockedNetwork', external_knowledge: 'pluginBlockedKnowledge', harness: 'pluginBlockedHarness',
  offline: 'pluginBlockedOffline', conflict: 'pluginBlockedConflict',
  installed: 'pluginAlreadyInstalled', occupied: 'pluginNameOccupied',
} satisfies Record<string, DomainCopyKey>;
type PluginAvailability = {
  available: number;
  official_available: number;
  refreshing?: boolean;
  reasons: Partial<Record<keyof typeof pluginBlockers, number>>;
};

type TextFieldProps = {
  field: FormTextField;
  labelKey: DomainCopyKey;
  value: string;
  onValue: (value: string) => void;
  placeholder?: string;
  hint?: string;
  rows?: number;
  spellCheck?: boolean;
  min?: number;
  max?: number;
  step?: string;
  required?: boolean;
  issue?: string;
};

type TextControl = HTMLInputElement | HTMLTextAreaElement;
type ConstraintIssue = { label: DomainCopyKey; limit?: string };

function constraintIssue(control: TextControl): ConstraintIssue | null {
  const { badInput, valueMissing, rangeUnderflow, rangeOverflow, stepMismatch } = control.validity;
  if (badInput) return { label: 'invalidNumber' };
  if (valueMissing) return { label: 'fieldRequired' };
  if (control instanceof HTMLInputElement) {
    if (rangeUnderflow) return { label: 'numberMinimum', limit: control.min };
    if (rangeOverflow) return { label: 'numberMaximum', limit: control.max };
    if (stepMismatch) return { label: 'wholeNumber' };
  }
  return null;
}

function constraintText(issue: ConstraintIssue, tx: DomainText) {
  return tx(issue.label).replace('{value}', issue.limit ?? '');
}

function TextField({ field, labelKey, value, onValue, placeholder, hint, rows, spellCheck,
  min, max, step, required, issue }: TextFieldProps) {
  const { tx } = useDomainText();
  const [localIssue, setLocalIssue] = useState<{ value: string; issue: ConstraintIssue } | null>(null);
  const id = 'domain-' + field;
  const message = issue || (localIssue?.value === value ? constraintText(localIssue.issue, tx) : '');
  function validate(control: TextControl) {
    const issue = constraintIssue(control);
    setLocalIssue(issue ? { value: control.value, issue } : null);
  }
  const control = {
    id, value, placeholder, spellCheck, required,
    'aria-labelledby': id + '-label',
    'aria-invalid': Boolean(message) || undefined,
    'aria-describedby': message ? id + '-error' : hint ? id + '-hint' : undefined,
    onBlur: (event: FocusEvent<TextControl>) => validate(event.currentTarget),
    onChange: (event: ChangeEvent<TextControl>) => {
      if (localIssue) validate(event.currentTarget);
      onValue(event.currentTarget.value);
    },
  };
  return (
    <label className="field">
      <FieldLabel id={id + '-label'} required={required}>{tx(labelKey)}</FieldLabel>
      {rows ? (
        <textarea className="textarea min-h-12" rows={rows} {...control} />
      ) : (
        <input className="input" type={min === undefined ? 'text' : 'number'} {...control} min={min} max={max} step={step}
          onKeyDown={event => {
            if (step === 'any' && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) event.preventDefault();
          }} />
      )}
      {message ? <FieldError id={id + '-error'}>{message}</FieldError> : hint && <span id={id + '-hint'} className="field__hint">{hint}</span>}
    </label>
  );
}

export function changedAdvancedFields(form: FormDraft) {
  const dataMode = developmentInputMode(form);
  return formKeys.filter(key => key !== 'goal' && (key !== 'fraction' || dataMode !== 'imported')
    && differsFromDefault(form, key));
}

export function advancedFieldProblem(form: HTMLFormElement, tx: DomainText): PreviewProblem | null {
  const invalid = form.querySelector<TextControl>('#domain-advanced :is(input, textarea):invalid');
  const issue = invalid && constraintIssue(invalid);
  return invalid && issue
    ? { message: constraintText(issue, tx), target: invalid.id.slice('domain-'.length) as FormTextField }
    : null;
}

type AdvancedDialogProps = {
  open: boolean;
  form: FormDraft;
  changedFields: (keyof FormDraft)[];
  onChange: (patch: Partial<FormDraft>) => void;
  onClose: () => void;
  onDone: () => void;
  problem: PreviewProblem | null;
  selectedVersion?: string;
  catalogueLoading: boolean;
  harnessUnavailable: boolean;
  previewSearch?: NativeWebSearchCapability;
};

export default function DomainAdvancedDialog({ open, form, changedFields, onChange, onClose, onDone, problem,
  selectedVersion, catalogueLoading, harnessUnavailable, previewSearch }: AdvancedDialogProps) {
  const { language, tx } = useDomainText();
  const { t } = useI18n();
  const dialog = useDialog(open);
  const doneButton = useRef<HTMLButtonElement>(null);
  const modelSettings = useResource<{ domain_models?: DomainModelReadiness }>('/api/settings', { enabled: open });
  const dataMode = developmentInputMode(form);
  const hasImports = dataMode !== 'generated';
  const fieldProps = (key: FormTextField) => ({
    field: key,
    value: form[key],
    onValue: (value: string) => onChange({ [key]: value }),
    issue: problem?.target === key ? problem.message : undefined,
  });
  const search = nativeWebSearchStatus(
    previewSearch ?? modelSettings.data?.domain_models?.native_web_search ?? (modelSettings.data ? 'unconfigured' : undefined),
    language,
  );
  const pluginQuery = new URLSearchParams({
    base: DOMAIN_BASE_HARNESS, version: selectedVersion ?? '', external: form.external ? '1' : '0', network: form.network ? '1' : '0',
  });
  const pluginStatus = usePollingResource<PluginAvailability>(
    selectedVersion ? '/api/domain/plugin-availability?' + pluginQuery : null,
    2500, { enabled: open, shouldPoll: result => result?.refreshing === true },
  );
  const pluginCounts = typeof pluginStatus.data?.available === 'number' ? pluginStatus.data : undefined;
  const pluginMessage = tx(pluginStatus.error || harnessUnavailable ? 'pluginAvailabilityFailed'
    : !selectedVersion && !catalogueLoading ? 'selectHarnessVersion' : 'loading');
  const pluginReasons = pluginCounts ? (Object.keys(pluginBlockers) as Array<keyof typeof pluginBlockers>)
    .flatMap(key => pluginCounts.reasons[key]
      ? [tx(pluginBlockers[key]).replace('{count}', String(pluginCounts.reasons[key]))] : []) : [];

  return (
    <dialog ref={dialog} id="domain-advanced" aria-labelledby="domain-advanced-title"
      className="dialog max-h-[min(42rem,84dvh)] max-w-xl flex-col overflow-hidden p-0 open:flex"
      onClick={event => closeOnBackdrop(event, onClose)} onCancel={event => {
        event.preventDefault();
        onClose();
      }}>
      <header className="flex shrink-0 items-center justify-between gap-3 border-b border-line px-5 py-4">
        <h2 id="domain-advanced-title" className="text-lg font-semibold">{tx('advanced')}</h2>
        <button type="button" className="btn btn--ghost size-8 min-h-0 shrink-0 p-0 text-lg"
          aria-label={tx('closeAdvanced')} onClick={onClose}>×</button>
      </header>
      <div id="domain-advanced-fields" className="grid min-h-0 gap-7 overflow-auto overscroll-contain p-5">
        <div className={fieldGroup}>
          {open && <section className="grid gap-2 rounded-lg bg-inset/65 p-3 text-xs" aria-label={tx('capabilities')} id="domain-capabilities">
            <div id="domain-preview-native-search" role="status">
              {search ? <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                <span className="text-muted">{search.label}</span>
                <span className={search.matched ? 'font-medium text-ok' : 'font-medium text-ink'}>{search.status}</span>
              </div> : <p className="text-muted">{tx(modelSettings.error ? 'webStatusUnavailable' : 'loading')}</p>}
            </div>
            <div id="domain-plugin-availability" role="status">
              {pluginCounts ? <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                <span className="text-muted">{tx('pluginAvailability')}</span>
                <span className="font-medium tabular-nums text-ink">{pluginCounts.available}</span>
                <span className="text-muted">{tx('officialPluginCount').replace('{official}', String(pluginCounts.official_available))}</span>
              </div> : <p className="text-muted">{pluginMessage}</p>}
              {pluginReasons.length > 0 && (
                <ul className="mt-1 list-disc ps-4 text-muted">{pluginReasons.map(reason => <li key={reason}>{reason}</li>)}</ul>
              )}
            </div>
          </section>}
          <fieldset className="grid min-w-0 gap-2">
            <legend className="mb-2 text-sm font-semibold">{t('Answering permissions', '答题权限')}</legend>
            <label className="flex items-start gap-2 text-sm">
              <input className="mt-1" type="checkbox" id="domain-external" checked={form.external} onChange={(event) => {
                const external = event.currentTarget.checked;
                onChange({ external, network: external && form.network });
              }} />
              <span>{tx('external')}</span>
            </label>
            <div className="ms-1.5 grid gap-0.5 border-s border-line ps-4">
              <label className="flex items-start gap-2 text-sm has-disabled:text-muted">
                <input className="mt-1" type="checkbox" id="domain-network" disabled={!form.external} checked={form.network}
                  aria-describedby={form.external ? undefined : 'domain-network-hint'}
                  onChange={(event) => onChange({ network: event.currentTarget.checked })} />
                <span>{tx('network')}</span>
              </label>
              {!form.external && <p id="domain-network-hint" className="ps-5 text-xs text-muted">
                {t('Enable external knowledge to allow internet access', '开启外部知识后可允许联网')}
              </p>}
            </div>
          </fieldset>
        </div>
        <fieldset className={fieldGroup}>
          <legend className="mb-3 text-sm font-semibold">{tx('requirementsAndSources')}</legend>
          <TextField {...fieldProps('rules')} labelKey="rules" rows={2} />
          <TextField {...fieldProps('sources')} labelKey="sourceLocations" rows={2} spellCheck={false} hint={tx('sourceLocationsHint')} />
          <TextField {...fieldProps('source-text')} labelKey="sourceText" rows={2} />
        </fieldset>
        <fieldset className={fieldGroup}>
          <legend className="mb-3 text-sm font-semibold">{tx('data')}</legend>
          <p className="field__hint">{tx('dataHint')}</p>
          {importFields.map(({ field, labelKey }) => (
            <TextField key={field} {...fieldProps(field)} labelKey={labelKey} rows={2} spellCheck={false} />
          ))}
          <div className={fieldLayout}>
            <TextField {...fieldProps('questions')} labelKey={hasImports ? 'additionalQuestions' : 'questionCount'}
              min={hasImports ? 0 : 2} required={hasImports} />
            {dataMode !== 'imported' && (
              <TextField {...fieldProps('fraction')} labelKey="validationShare" min={1} max={99} required={dataMode === 'pool'} />
            )}
          </div>
        </fieldset>
        <fieldset className={fieldGroup}>
          <legend className="mb-3 text-sm font-semibold">{tx('settings')}</legend>
          <div className={fieldLayout}>
            {executionFields.map(({ field, ...options }) => <TextField key={field} {...fieldProps(field)} {...options} />)}
          </div>
          <TextField {...fieldProps('title')} labelKey="runName" />
          <TextField {...fieldProps('base-dir')} labelKey="baseDir" spellCheck={false} placeholder="/path/to/config-directory" />
        </fieldset>
      </div>
      <footer className="flex shrink-0 items-center gap-3 border-t border-line px-5 py-3">
        {changedFields.length > 0 && (
          <button type="button" onClick={() => {
            onChange(advancedDefaults);
            doneButton.current?.focus();
          }} className="btn btn--ghost btn--sm text-muted hover:text-ink"
            aria-label={t('Restore all advanced settings', '恢复所有进阶设置的默认值')}>
            {t('Restore defaults', '恢复默认')}
          </button>
        )}
        <button ref={doneButton} type="button" id="domain-advanced-done"
          className="btn btn--primary btn--sm ms-auto" onClick={onDone}>{t('Done', '完成')}</button>
      </footer>
    </dialog>
  );
}
