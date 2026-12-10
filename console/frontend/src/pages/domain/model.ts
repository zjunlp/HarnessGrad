import { modelSetupErrors, previewErrors, stages } from './copy';
import type { DomainCopyKey, DomainLanguage, DomainText } from './copy';
import { modelProbeLabel } from '../../core/modelCapabilities';
import type { NativeWebSearchCapability } from '../../core/modelCapabilities';
import type { ModelSettingsDestination } from '../../shell/settingsNavigation';
import type { RunActivity } from './activity';

export type StageGroup = 'data' | 'baseline' | 'candidates' | 'frozen';
export const DOMAIN_BASE_HARNESS = 'codex';

export type DomainHarnessInstallation = { version: string; verified: boolean; adapter_version: string | null };
export type DomainHarnessCatalogue = {
  harnesses: string[];
  installations: Partial<Record<typeof DOMAIN_BASE_HARNESS, {
    default_mode: 'fixed';
    modes: { fixed: DomainHarnessInstallation[] };
  }>>;
};
export type DomainPreview = {
  ok: boolean;
  native_web_search?: NativeWebSearchCapability;
  installation?: DomainHarnessInstallation & { sha256: string };
};

type Metric = number | null;
type Scores = { score: Metric; count?: Metric };
export type Comparison = {
  attempt: Metric;
  adopted: boolean;
  incumbent_score: Metric;
  candidate_score: Metric;
  gain: Metric;
  p_value: Metric;
  reason?: string | null;
};

export type RunReference = {
  id: string;
  label?: string;
  status: 'pending' | 'loaded' | 'failed';
  reason?: 'unavailable_local' | 'unavailable_web' | 'invalid_text';
  retryable?: boolean;
  replaceable?: boolean;
};

export type WorkflowModelChange = { current?: string; next?: string; token: string };

export type RunPluginBundle = {
  status: 'ready' | 'package_unavailable';
  ref?: string;
  reason?: 'archive_invalid' | 'manifest_invalid' | 'pin_unavailable' | 'pin_invalid' | 'storage_unavailable';
  library_status?: 'ready' | 'pending';
};

export type FrozenOutcome = {
  stop_basis?: 'target_met' | 'scope_complete' | 'no_supported_plan' | 'statistical_limit';
  target?: Metric;
  target_met?: boolean;
  base_harness?: { name: string; version: string | null; sha256: string | null };
  plugin_changes?: { added: string[]; modified: { from: string; to: string }[]; removed: string[] };
};

type RunScoringIssue = {
  code: 'judge-configuration' | 'judge-calibration';
  missing?: string[];
};

export type RunDetail = {
  id: string;
  stage: string;
  title?: string | null;
  base_harness_name?: string | null;
  base_harness_cli_version?: string | null;
  base_harness_adapter_version?: string | null;
  actor_probe?: Record<string, unknown>;
  actor_profile_editable?: boolean;
  native_web_search?: NativeWebSearchCapability;
  phase?: Metric;
  attempt?: Metric;
  failed_operation?: string | null;
  failure_code?: 'worker_start_failed';
  current_sha256?: string | null;
  data_counts?: { train: number; validation: number };
  data_plan?: { train: number; validation: number } | null;
  validation?: Scores | null;
  comparison?: Comparison | null;
  summary?: { source_count: Metric; import_count: Metric; questions: Metric; trials: Metric } | null;
  references?: RunReference[];
  can_add_reference?: boolean;
  workflow_model_change?: WorkflowModelChange;
  plugin_bundle?: RunPluginBundle;
  frozen_outcome?: FrozenOutcome;
  job?: { operation: string; completed: Metric; total: Metric; started_at?: Metric } | null;
  activity?: RunActivity;
  progress?: { completed_comparisons: number; adopted_candidates: number };
  issue?: string | null;
  outcome?: 'needs_material';
  scoring_issue?: RunScoringIssue | null;
  active?: boolean;
  command?: { action?: string; status: string; error_code?: string; can_pause?: boolean };
  created_at?: Metric;
  updated_at?: Metric;
  detail_revision?: string;
};

export const apiRunPath = (id: string) => '/api/domain/' + encodeURIComponent(id);
export const runHref = (id: string) => '/domain.html?run=' + encodeURIComponent(id);

export function failedRun(run: RunDetail) {
  return !run.active && run.stage !== 'scoring_blocked' && Boolean(run.issue || run.stage === 'initialization_failed' || run.stage === 'incomplete'
    || run.command?.status === 'failed' || run.command?.status === 'interrupted');
}

const judgeFields = { BASE_URL: 'modelAddress', MODEL: 'modelName', API_KEY: 'modelKey' } as const;
const judgeProfiles = [
  { side: 'domain_judge', profile: 'judgeProfile', prefix: 'HG_CUSTOMIZATION_JUDGE_' },
  { side: 'domain_judge_review', profile: 'reviewProfile', prefix: 'HG_CUSTOMIZATION_JUDGE_REVIEW_' },
] as const;

function missingJudgeFields(missing: unknown) {
  if (!Array.isArray(missing)) return [];
  const names = new Set(missing);
  return judgeProfiles.flatMap(profile => {
    const labels = Object.entries(judgeFields)
      .filter(([field]) => names.has(profile.prefix + field)).map(([, label]) => label);
    return labels.length ? [{ ...profile, labels }] : [];
  });
}

export function missingJudgeSettingsLabel(missing: unknown, tx: DomainText) {
  const settings = missingJudgeFields(missing).map(({ profile, labels }) =>
    tx(profile) + ' (' + labels.map(tx).join(', ') + ')');
  return settings.length ? tx('missingJudgeSettings').replace('{settings}', settings.join(', ')) : '';
}

export function scoringSettingsDestination(missing: unknown): ModelSettingsDestination {
  const profiles = missingJudgeFields(missing);
  return profiles.length === 1 ? { side: profiles[0].side } : {};
}

export function modelSettingsDestination(payload: Record<string, unknown> | undefined | null): ModelSettingsDestination | undefined {
  const code = payload?.error;
  if (typeof code !== 'string' || (!modelSetupErrors.has(code) && code !== 'domain-workflow-model-change-unavailable')) return;
  if (code.startsWith('domain-actor-')) {
    return payload?.actor_profile_editable === false ? undefined : { side: 'domain_actor' };
  }
  if (code.startsWith('domain-judge-')) return scoringSettingsDestination(payload?.missing);
  return { side: 'customization' };
}

export function modelSetupErrorLabel(payload: Record<string, unknown> | undefined | null, tx: DomainText, language: DomainLanguage) {
  const code = payload?.error;
  if (typeof code !== 'string') return '';
  const key = modelSetupErrors.get(code);
  if (!key) return '';
  if (code === 'domain-actor-model-probe-failed') {
    const reason = modelProbeLabel(asObject(payload?.actor_probe) ?? {}, language);
    const sentence = /[.。]$/.test(reason) ? reason : reason + (language === 'zh' ? '。' : '.');
    return tx(payload?.actor_profile_editable === false ? 'serverActorProbeFailed' : key).replace('{reason}', sentence);
  }
  if (code.startsWith('domain-actor-') && payload?.actor_profile_editable === false) {
    return tx(code === 'domain-actor-model-changed' ? 'serverActorModelChanged' : 'serverActorConfig');
  }
  const missing = code === 'domain-judge-models-unavailable' ? missingJudgeSettingsLabel(payload?.missing, tx) : '';
  return missing ? tx(key) + ' ' + missing : tx(key);
}

export function stageInfo(stage: string | null | undefined) {
  if (!stage || !Object.hasOwn(stages, stage)) return undefined;
  const [group, en, zh] = stages[stage];
  return { group, labels: [en, zh] as const };
}

export function stageLabel(stage: string | null | undefined, language: DomainLanguage) {
  const info = stageInfo(stage);
  return info?.labels[language === 'zh' ? 1 : 0] ?? (language === 'zh' ? '未知阶段' : 'Unknown stage');
}

export function dateOf(seconds: unknown) {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds)) return null;
  const date = new Date(seconds * 1000);
  return Number.isNaN(date.getTime()) ? null : date;
}

const relativeUnits = [
  ['year', 365 * 24 * 60 * 60], ['month', 30 * 24 * 60 * 60], ['day', 24 * 60 * 60],
  ['hour', 60 * 60], ['minute', 60], ['second', 1],
] as const;

export function relativeDate(date: Date, now: number, formatter: Intl.RelativeTimeFormat) {
  const seconds = (date.getTime() - now) / 1000;
  const [unit, size] = relativeUnits.find(([, size]) => Math.abs(seconds) >= size) ?? ['second', 1];
  return formatter.format(Math.trunc(seconds / size), unit);
}

export function formatNumber(value: unknown, language: DomainLanguage, asPercent = false) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  const format = new Intl.NumberFormat(language, {
    style: asPercent ? 'percent' : 'decimal',
    maximumFractionDigits: asPercent ? 2 : 4,
  });
  return format.format(value);
}

export const formDefaults = {
  goal: '',
  rules: '',
  sources: '',
  'source-text': '',
  train: '',
  validation: '',
  pool: '',
  questions: '',
  fraction: '',
  external: false,
  network: false,
  target: '',
  gain: '0',
  alpha: '0.05',
  trials: '1',
  'request-timeout': '600',
  'actor-timeout': '300',
  'verify-timeout': '30',
  title: '',
  'base-dir': '',
};

export type FormDraft = typeof formDefaults;
export type FormTextField = {
  [K in keyof FormDraft]: FormDraft[K] extends string ? K : never;
}[keyof FormDraft];
type DataPurpose = 'train' | 'validation' | 'pool';
const importPurposes: readonly DataPurpose[] = ['train', 'validation', 'pool'];

export type CreateBody = {
  config: ReturnType<typeof serializeForm>;
  mode: 'run';
  base_harness: typeof DOMAIN_BASE_HARNESS;
  harness_version: string;
  base_dir?: string;
  title?: string;
};

export class DraftError extends Error {
  constructor(readonly copyKey: DomainCopyKey, readonly field?: string) {
    super(copyKey);
  }
}

const split = (value: string) => value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);

export function developmentInputMode(draft: FormDraft) {
  if (draft.validation.trim()) return 'imported';
  if (draft.pool.trim()) return 'pool';
  return draft.train.trim() ? 'imported' : 'generated';
}

function serializeForm(draft: FormDraft) {
  const rules = draft.rules.trim();
  const questions = draft.questions.trim() ? Number(draft.questions) : undefined;
  const validationFraction = developmentInputMode(draft) !== 'imported' && draft.fraction.trim()
    ? Number(draft.fraction) / 100 : undefined;
  const sourceLocations = split(draft.sources);
  const sources: Record<string, string>[] = sourceLocations.map((source, index) => ({
    id: 'source-' + (index + 1),
    [/^https:\/\//i.test(source) ? 'url' : 'path']: source,
  }));
  if (draft['source-text'].trim()) sources.push({ id: 'reference-text', text: draft['source-text'].trim() });
  const imports = importPurposes.flatMap((purpose) => split(draft[purpose]).map((path) => ({ path, purpose })));

  return {
    schema: 'harnessgrad.domain.v1',
    goal: draft.goal,
    ...(questions === undefined || questions > 0 ? { task_brief_source: true } : {}),
    harness: `base_harness/${DOMAIN_BASE_HARNESS}`,
    sources,
    protocol: {
      ...(rules ? { description: rules } : {}),
      external_knowledge: draft.external,
      network: draft.network ? 'internet' : 'none',
      aggregation: 'mean_task_score',
      turn_aggregation: 'mean',
    },
    data: {
      ...(questions === undefined ? {} : { questions }),
      ...(validationFraction === undefined ? {} : { validation_fraction: validationFraction }),
      imports,
    },
    execution: {
      request_timeout_s: Number(draft['request-timeout']),
      actor_timeout_s: Number(draft['actor-timeout']),
      verify_timeout_s: Number(draft['verify-timeout']),
      trials: Number(draft.trials),
    },
    acceptance: { alpha: Number(draft.alpha), min_gain: Number(draft.gain) / 100 },
    ...(draft.target.trim() ? { target: Number(draft.target) / 100 } : {}),
  };
}

const asObject = (value: unknown): Record<string, unknown> | undefined => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
);

export function validateAdvancedDraft(draft: FormDraft) {
  if (split(draft.sources).some(source => /^http:\/\//i.test(source))) {
    return new DraftError('sourceHTTPS', 'config.sources');
  }
  if (draft['base-dir'].trim() && !draft['base-dir'].trim().startsWith('/')) {
    return new DraftError('absolutePath', 'base_dir');
  }
  if (Array.from(draft.title.trim()).length > 80) return new DraftError('titleLength', 'title');
  return null;
}

export function createBody(draft: FormDraft, harnessVersion: string): CreateBody {
  const issue = validateAdvancedDraft(draft);
  if (issue) throw issue;
  const config = serializeForm(draft);
  if (!config.goal.trim()) throw new DraftError('needValidForm', 'config.goal');
  const base = draft['base-dir'].trim();
  const title = draft.title.trim();
  return { config, mode: 'run', base_harness: DOMAIN_BASE_HARNESS, harness_version: harnessVersion,
    ...(base ? { base_dir: base } : {}), ...(title ? { title } : {}) };
}

const previewFields = new Map<string, readonly [DomainCopyKey, PreviewProblem['target']]>([
  ['config', ['configuration', null]], ['config.goal', ['goal', 'goal']],
  ['config.harness', ['harness', 'harness']], ['config.sources', ['sources', 'sources']],
  ['harness_version', ['harnessVersion', 'harness']], ['installation_sha256', ['harnessVersion', 'harness']],
  ['config.data.questions', ['questionCount', 'questions']], ['config.data.validation_fraction', ['validationShare', 'fraction']],
  ['config.plugins.library', ['pluginLibrary', null]], ['base_dir', ['fieldBaseDir', 'base-dir']],
  ['title', ['fieldTitle', 'title']], ['operator', ['operator', null]],
]);

export type PreviewProblem = { message: string; target: FormTextField | 'harness' | null; modelSettings?: ModelSettingsDestination };
export function previewProblem(error: unknown, response: { status: number; payload: unknown } | null,
  body: CreateBody | undefined, tx: DomainText, language: DomainLanguage, checking: boolean): PreviewProblem {
  const result = asObject(response?.payload);
  const setupMessage = modelSetupErrorLabel(result, tx, language);
  if (setupMessage) return { message: setupMessage, target: null, modelSettings: modelSettingsDestination(result) };
  if (checking && response?.status === 404) return { message: tx('oldConsole'), target: null };
  const field = typeof result?.field === 'string' ? result.field : error instanceof DraftError ? error.field : undefined;
  const code = typeof result?.error === 'string' ? result.error : undefined;
  const reference = field?.match(/^config\.sources\[(\d+)\]\.path$/);
  const dataset = field?.match(/^config\.data\.imports\[(\d+)\]\.path$/);
  let [label, target]: readonly [DomainCopyKey, PreviewProblem['target']] = previewFields.get(field ?? '') ?? ['configuration', null];
  if (reference) [label, target] = ['sourcePath', 'sources'];
  if (dataset) [label, target] = ['importPath', body?.config.data.imports[Number(dataset[1])]?.purpose ?? null];
  const position = reference ?? dataset;
  const labelText = position ? tx(label).replace('{number}', formatNumber(Number(position[1]) + 1, language)) : tx(label);
  const key = error instanceof DraftError ? error.copyKey : previewErrors.get(code ?? '') ?? (field ? 'badValue' : 'requestFailed');
  const message = tx(key).replace('{field}', labelText);
  return { message, target };
}

export function revealDetails(element: HTMLElement) {
  for (let section = element.closest('details'); section; section = section.parentElement?.closest('details') ?? null) {
    section.open = true;
  }
}
