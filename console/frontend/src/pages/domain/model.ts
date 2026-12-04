import { previewErrors, stages } from './copy';
import type { DomainCopyKey, DomainLanguage, DomainText } from './copy';

export type StageGroup = 'data' | 'baseline' | 'candidates' | 'frozen';
export type FinalState = 'not_run' | 'running' | 'completed' | 'incomplete';
export type DomainMode = 'form' | 'json';
export type CreateAction = 'run' | 'init';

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

export type RunDetail = {
  id: string;
  stage: string;
  title?: string | null;
  base_harness_name?: string | null;
  phase?: Metric;
  attempt?: Metric;
  failed_operation?: string | null;
  current_sha256?: string | null;
  data_counts?: { train: number; validation: number };
  validation?: Scores | null;
  comparison?: Comparison | null;
  comparisons?: Comparison[];
  summary?: { source_count: Metric; import_count: Metric; questions: Metric; trials: Metric } | null;
  final_test?: FinalState;
  final_result?: Scores | null;
  job?: { operation: string; completed: Metric; total: Metric } | null;
  progress?: { completed_comparisons: number; adopted_candidates: number };
  issue?: string | null;
  active?: boolean;
  command?: { action?: string; status: string; error_code?: string };
  created_at?: Metric;
  updated_at?: Metric;
};

export const apiRunPath = (id: string) => '/api/domain/' + encodeURIComponent(id);
export const runHref = (id: string) => '/domain.html?run=' + encodeURIComponent(id);

export function failedRun(run: RunDetail) {
  return !run.active && Boolean(run.issue || run.stage === 'initialization_failed' || run.stage === 'incomplete'
    || run.command?.status === 'failed' || run.command?.status === 'interrupted');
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
  harness: 'codex',
  rules: '',
  sources: '',
  'source-text': '',
  train: '',
  validation: '',
  pool: '',
  questions: '12',
  fraction: '50',
  external: false,
  network: false,
  target: '',
  gain: '0',
  alpha: '0.05',
  trials: '1',
  'request-timeout': '180',
  'actor-timeout': '300',
  'verify-timeout': '30',
  title: '',
  'base-dir': '',
};

export type FormDraft = typeof formDefaults;
export type FormTextField = {
  [K in keyof FormDraft]: FormDraft[K] extends string ? K : never;
}[keyof FormDraft];
type InputTarget = FormTextField | 'config-json';
type DataPurpose = 'train' | 'validation' | 'pool';
const importPurposes: readonly DataPurpose[] = ['train', 'validation', 'pool'];
type DomainConfig = Record<string, unknown>;

export type CreateBody = {
  config: DomainConfig;
  mode: CreateAction;
  base_harness?: string;
  base_dir?: string;
  title?: string;
};

export class DraftError extends Error {
  constructor(readonly copyKey: DomainCopyKey, readonly field?: string) {
    super(copyKey);
  }
}

const split = (value: string) => value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
export function serializeForm(draft: FormDraft) {
  const goal = draft.goal.trim();
  const questions = Number(draft.questions.trim());
  const sourceLocations = split(draft.sources);
  if (sourceLocations.some((source) => /^http:\/\//i.test(source))) {
    throw new DraftError('sourceHTTPS', 'config.sources');
  }
  const sources: DomainConfig[] = sourceLocations.map((source, index) => ({
    id: 'source-' + (index + 1),
    [/^https:\/\//i.test(source) ? 'url' : 'path']: source,
  }));
  if (draft['source-text'].trim()) sources.push({ id: 'reference-text', text: draft['source-text'].trim() });
  if (!sources.length && questions > 0 && goal) sources.push({ id: 'task-brief', text: goal });
  const imports = importPurposes.flatMap((purpose) => split(draft[purpose]).map((path) => ({ path, purpose })));

  return {
    schema: 'harnessgrad.domain.v1',
    goal,
    harness: `base_harness/${draft.harness}`,
    sources,
    protocol: {
      description: draft.rules.trim() || goal,
      external_knowledge: draft.external,
      network: draft.network ? 'internet' : 'none',
      aggregation: 'mean_task_score',
      turn_aggregation: 'mean',
    },
    data: { questions, validation_fraction: Number(draft.fraction) / 100, imports },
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

function parseConfig(draft: FormDraft, mode: DomainMode, json: string): DomainConfig {
  if (mode === 'form') {
    const config = serializeForm(draft);
    if (!config.goal || !draft.harness) {
      throw new DraftError('needValidForm', config.goal ? 'config.harness' : 'config.goal');
    }
    return config;
  }
  try {
    const value = asObject(JSON.parse(json));
    if (value) return value;
  } catch {
    // Report a localized validation error below.
  }
  throw new DraftError('invalidJSON', 'config');
}

export function createBody(draft: FormDraft, mode: DomainMode, json: string, action: CreateAction,
  generatedBaseHarness?: string): CreateBody {
  const config = parseConfig(draft, mode, json);
  const harness = mode === 'form' ? draft.harness : generatedBaseHarness;
  const base = draft['base-dir'].trim();
  const title = draft.title.trim();
  if (base && !base.startsWith('/')) throw new DraftError('absolutePath', 'base_dir');
  if (Array.from(title).length > 80) throw new DraftError('titleLength', 'title');
  return { config, mode: action, ...(harness ? { base_harness: harness } : {}),
    ...(base ? { base_dir: base } : {}), ...(title ? { title } : {}) };
}

const previewFields = new Map<string, readonly [DomainCopyKey, InputTarget | null]>([
  ['config', ['configuration', null]], ['config.goal', ['goal', 'goal']],
  ['config.harness', ['harness', 'harness']], ['config.sources', ['sources', 'sources']],
  ['config.plugins.library', ['pluginLibrary', null]], ['base_dir', ['fieldBaseDir', 'base-dir']],
  ['title', ['fieldTitle', 'title']], ['operator', ['operator', null]],
]);

function importPurpose(body: CreateBody | undefined, index: number) {
  const entries = asObject(body?.config.data)?.imports;
  if (!Array.isArray(entries)) return null;
  const purpose = asObject(entries[index])?.purpose;
  return importPurposes.find((entry) => entry === purpose) ?? null;
}

export type PreviewProblem = { message: string; target: InputTarget | null };
export function previewProblem(error: unknown, response: { status: number; payload: unknown } | null,
  mode: DomainMode, body: CreateBody | undefined, tx: DomainText, language: DomainLanguage, checking: boolean): PreviewProblem {
  if (checking && response?.status === 404) return { message: tx('oldConsole'), target: null };
  const result = asObject(response?.payload);
  const field = typeof result?.field === 'string' ? result.field : error instanceof DraftError ? error.field : undefined;
  const code = typeof result?.error === 'string' ? result.error : undefined;
  const reference = field?.match(/^config\.sources\[(\d+)\]\.path$/);
  const dataset = field?.match(/^config\.data\.imports\[(\d+)\]\.path$/);
  let [label, target]: readonly [DomainCopyKey, InputTarget | null] = previewFields.get(field ?? '') ?? ['configuration', null];
  if (reference) [label, target] = ['sourcePath', 'sources'];
  if (dataset) [label, target] = ['importPath', importPurpose(body, Number(dataset[1]))];
  if (mode === 'json' && field?.startsWith('config')) target = 'config-json';
  const position = reference ?? dataset;
  const labelText = position ? tx(label).replace('{number}', formatNumber(Number(position[1]) + 1, language)) : tx(label);
  const key = error instanceof DraftError ? error.copyKey : previewErrors.get(code ?? '') ?? (field ? 'badValue' : 'requestFailed');
  return { message: tx(key).replace('{field}', labelText), target };
}

export function revealDetails(element: HTMLElement) {
  for (let section = element.closest('details'); section; section = section.parentElement?.closest('details') ?? null) {
    section.open = true;
  }
}
