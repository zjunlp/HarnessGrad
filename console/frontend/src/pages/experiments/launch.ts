import type { VersionLabel } from "../observability/versionLabels";
import demoSmoke from "../../../../../scenarios/demo-smoke.json";
import { ApiError } from "../../core/http";

export type Dataset = { name: string; kind?: string };
export type Method = { name: string; self_contained?: boolean };
export type Improver = { name: string; kind: string; model?: string; models?: string[]; label?: string };
export type Versions = { default_mode: string; modes: Record<string, { version: string; verified: boolean }[]> };
type Count = number | "";

export interface LaunchConfig {
  record_baseline: boolean;
  baseline_run?: string;
  dataset: string;
  harness: string;
  harness_mode: string;
  harness_version: string;
  task_source?: "url" | "vllm";
  task_service_id?: string;
  task_backend: "mock" | "openai";
  task_model: string;
  task_base_url: string;
  task_api_key: string;
  method: string;
  improver: string;
  improver_model?: string;
  meta_source?: "api" | "url" | "vllm";
  meta_base_url?: string;
  meta_api_key?: string;
  meta_service_id?: string;
  rounds: Count;
  jobs: Count;
  trials: Count;
  sampling: string;
}

export interface Catalogue {
  datasets: Dataset[];
  harnesses: string[];
  candidates?: { name: string }[];
  library_unavailable?: boolean;
  library_versions?: (VersionLabel & { ref: string; library: string })[];
  improvers?: Improver[];
  methods?: Method[];
  task_models?: string[];
  installations?: Record<string, Versions>;
  defaults?: Partial<Omit<LaunchConfig, "task_api_key" | "meta_api_key">> & {
    task_base_url_redacted?: boolean;
    task_base_url_reenter?: boolean;
    task_api_key_set?: boolean;
  };
}

export interface Preview {
  preflight: { ok: boolean; error?: string; detail?: string; warning?: string; prepare_commands?: string[] };
  argv?: string[];
  scope?: {
    dataset?: string;
    side?: string;
    split?: string;
    sampling?: string;
    task_count?: number | null;
    rounds?: number;
    trials_per_task?: number;
    jobs?: number;
    solver?: { backend?: string; model?: string | null; wire?: string };
    editor?: { method?: string; improver?: string; model?: string | null; kind?: string; active?: boolean };
  };
  installation?: { version: string; mode: string; verified: boolean; sha256: string };
  custom_method_sha256?: string;
}

export interface LaunchResponse { run_id?: string; experiment_name?: string; argv?: string[]; }
export interface LaunchLog { text?: string; truncated?: boolean; }

const methodLabels: Record<string, string> = {
  ahe: "AHE", dgm: "DGM", gepa: "GEPA", adas: "ADAS", ace: "ACE", skillopt: "SkillOpt",
  opro: "OPRO", meta_harness: "Meta-Harness", evo_harness: "Evo-Harness", evoprompt: "EvoPrompt",
  arbor: "Arbor", darwinx: "DarwinX", modular_rsi: "Modular RSI", dream_rsi: "Dream-RSI",
  harnessx: "HarnessX", hyperagents: "HyperAgents", lightrsi: "LightRSI", rrsi: "RRSI",
  sica_ci: "SICA", tthe: "TTHE", noop: "No-op", raise_step_cap: "Raise step cap", llm_improver: "LLM Improver",
};

export function labelMethod(name: string, t?: (en: string, zh: string) => string) {
  if (name.startsWith("custom:")) return name.slice(7) + (t ? t(" (custom)", "（自定义）") : "");
  return Object.hasOwn(methodLabels, name) ? methodLabels[name] : name;
}

export function listedMethods(catalogue: Catalogue) {
  return (catalogue.methods ?? []).filter(({ name }) => !["a", "b", "echo_base", "none"].includes(name));
}

export const mockSolver = {
  task_source: undefined, task_service_id: undefined, task_backend: "mock", task_model: "mock",
  task_base_url: "", task_api_key: "",
} as const;

const deepSeek = { url: "https://api.deepseek.com/v1", model: "deepseek-flash" };
const openAI = { url: "https://api.openai.com/v1", model: "gpt-5.4" };

export const cliConnection = {
  meta_source: undefined, meta_service_id: undefined, meta_base_url: undefined,
  meta_api_key: undefined, improver_model: undefined,
};

export function editorConnection(source: string, editor: string): Partial<LaunchConfig> {
  if (source === "api") return { ...cliConnection, meta_source: source,
    meta_base_url: editor === "codex" ? openAI.url : deepSeek.url };
  if (source === "url" || source === "vllm") return { ...cliConnection, meta_source: source };
  return cliConnection;
}

function apiProfile(harness: string) {
  if (harness === "deepseek-harness") return deepSeek;
  if (harness === "codex") return openAI;
}

export function apiSolver(catalogue: Catalogue, harness: string) {
  const defaults = catalogue.defaults ?? {};
  let url = defaults.task_base_url || "";
  let model = defaults.task_model === "mock" ? "" : defaults.task_model || "";
  const profile = apiProfile(harness);
  if (profile) {
    // Keep custom gateways together with their configured model. Never mix the two providers' defaults.
    const mismatch = profile === deepSeek
      ? /^https?:\/\/api\.openai\.com(\/|$)/i.test(url) || /^(gpt-|o[134]\b|codex-)/i.test(model)
      : /^https?:\/\/api\.deepseek\.com(\/|$)/i.test(url) || /^deepseek-/i.test(model);
    if (mismatch || (!url && !defaults.task_base_url_redacted)) url = profile.url;
    if (mismatch || !model) model = profile.model;
  }
  return { ...mockSolver, task_backend: "openai" as const, task_model: model, task_base_url: url };
}

export function harnessSolver(catalogue: Catalogue, harness: string) {
  if (harness === "loop") return mockSolver;
  if (apiProfile(harness)) return apiSolver(catalogue, harness);
}

export function initialConfig(catalogue: Catalogue, candidate: string | null, version: string | null = null): LaunchConfig {
  const defaults = catalogue.defaults ?? {};
  const personal = catalogue.candidates?.some(({ name }) => name === candidate);
  const harness = version ? "library:" + version : personal ? "candidate:" + candidate : defaults.harness || catalogue.harnesses[0] || "";
  const hasDemo = catalogue.datasets.some(({ name }) => name === demoSmoke.dataset);
  const useApi = !hasDemo && (apiProfile(harness) || defaults.task_backend === "openai");
  return {
    record_baseline: true,
    dataset: hasDemo ? demoSmoke.dataset : defaults.dataset || catalogue.datasets[0]?.name || "",
    harness,
    harness_mode: catalogue.installations?.[harness]?.default_mode || "",
    harness_version: "",
    ...(useApi ? apiSolver(catalogue, harness) : mockSolver),
    method: "none",
    improver: defaults.improver || catalogue.improvers?.find(({ kind }) => kind === "cli")?.name || "",
    rounds: demoSmoke.rounds,
    jobs: demoSmoke.budget.jobs,
    trials: demoSmoke.trials,
    sampling: demoSmoke.sampling,
  };
}

export function editorOptions(catalogue: Catalogue, config: LaunchConfig) {
  const single = config.record_baseline || config.rounds === 0 || config.method === "none";
  const selfContained = config.method.startsWith("custom:") ||
    catalogue.methods?.some(({ name, self_contained }) => name === config.method && self_contained);
  const choices = (catalogue.improvers ?? []).filter(({ kind }) => kind === "cli");
  const allowNone = single || Boolean(selfContained);
  const valid = choices.some(({ name }) => name === config.improver) || (allowNone && config.improver === "none");
  const fallback = choices.find(({ name }) => name === catalogue.defaults?.improver)?.name ||
    choices[0]?.name || (allowNone ? "none" : "");
  const selected = single ? "none" : valid ? config.improver : fallback;
  const defaultModel = config.meta_source ? "" : choices.find(choice => choice.name === selected)?.model || "";
  const model = selected === "none" ? "" : config.improver_model ?? defaultModel;
  return { choices, allowNone, selected, single, defaultModel, model };
}

export function invalidEditorModel(catalogue: Catalogue, config: LaunchConfig) {
  if (!config.improver_model?.trim()) return false;
  const { selected, model } = editorOptions(catalogue, config);
  // Check common copy/paste mistakes without guessing which models a provider offers.
  return (selected === "codex" || selected === "dsh") &&
    /[\s"'“”‘’`\\]|^(-|model=)|:\/\//i.test(model.trim());
}

export const counts = [
  { key: "rounds", en: "Improvement rounds", zh: "改进轮数", min: 0, max: 20 },
  { key: "jobs", en: "Concurrent jobs", zh: "并发作业", min: 1, max: 64 },
  { key: "trials", en: "Trials per task", zh: "每题试跑次数", min: 1, max: 3 },
] as const;

export function invalidCounts(config: LaunchConfig) {
  return counts.filter(({ key, min, max }) => {
    if (key === "rounds" && config.record_baseline) return false;
    const value = config[key];
    return value === "" || !Number.isInteger(value) || value < min || value > max;
  });
}

export const isSha256 = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

export function argValue(argv: string[] | undefined, flag: string) {
  const index = argv?.indexOf(flag) ?? -1;
  return index >= 0 ? argv?.[index + 1] ?? "" : "";
}

export function launchFields(catalogue: Catalogue, config: LaunchConfig) {
  const editor = editorOptions(catalogue, config);
  return {
    ...config,
    method: config.record_baseline ? "none" : config.method,
    rounds: editor.single ? 0 : config.rounds,
    ...(editor.single || editor.selected === "none" || !config.meta_source ? cliConnection : {}),
    improver: editor.selected,
    improver_model: editor.model.trim() || editor.defaultModel,
    task_model: config.task_backend === "mock" ? "mock" : config.task_model,
    task_base_url: config.task_backend === "mock" ? "" : config.task_base_url,
    task_api_key: config.task_backend === "mock" ? "" : config.task_api_key,
  };
}

export function confirmedFields(catalogue: Catalogue, config: LaunchConfig, preview: Preview) {
  const fields = launchFields(catalogue, config);
  const installation = preview.installation;
  if (catalogue.installations?.[fields.harness] &&
      (!isSha256(installation?.sha256) || (fields.harness_mode && fields.harness_mode !== installation?.mode) ||
        (fields.harness_version && fields.harness_version !== installation?.version))) return null;
  const candidate = fields.harness.startsWith("candidate:") || fields.harness.startsWith("library:");
  const candidate_sha256 = candidate ? argValue(preview.argv, "--expected-harness-sha256") : "";
  const candidate_filesystem_sha256 = candidate ? argValue(preview.argv, "--expected-harness-filesystem-sha256") : "";
  const custom = fields.method.startsWith("custom:") && fields.rounds !== 0;
  const custom_method_sha256 = custom ? preview.custom_method_sha256 ?? "" : "";
  if (candidate && (!isSha256(candidate_sha256) || !isSha256(candidate_filesystem_sha256))) return null;
  if (custom && !isSha256(custom_method_sha256)) return null;
  return {
    ...fields, installation_sha256: installation?.sha256 || "", candidate_sha256,
    candidate_filesystem_sha256, custom_method_sha256,
  };
}

type ErrorDetails = { detail?: string; error?: string };

export function launchError(error: unknown): ErrorDetails {
  if (error instanceof ApiError && error.payload !== null && typeof error.payload === "object") {
    const payload = error.payload as Record<string, unknown>;
    return {
      detail: typeof payload.detail === "string" ? payload.detail : undefined,
      error: typeof payload.error === "string" ? payload.error : undefined,
    };
  }
  return { detail: error instanceof Error ? error.message : String(error) };
}
