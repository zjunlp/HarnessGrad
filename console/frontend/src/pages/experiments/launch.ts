import { ApiError } from "../../core/http";

export type Dataset = { name: string; kind?: string };
export type Method = { name: string; self_contained?: boolean };
export type Improver = { name: string; kind: string; model?: string; label?: string };
export type Versions = { default_mode: string; modes: Record<string, { version: string; verified: boolean }[]> };
type Count = number | "";

export interface LaunchConfig {
  dataset: string;
  harness: string;
  harness_mode: string;
  harness_version: string;
  task_backend: "mock" | "openai";
  task_model: string;
  task_base_url: string;
  task_api_key: string;
  method: string;
  improver: string;
  improver_model: string;
  rounds: Count;
  jobs: Count;
  trials: Count;
  sampling: string;
}

export interface Catalogue {
  datasets: Dataset[];
  harnesses: string[];
  candidates?: { name: string }[];
  improvers?: Improver[];
  methods?: Method[];
  task_models?: string[];
  meta_models?: string[];
  installations?: Record<string, Versions>;
  defaults?: Partial<Omit<LaunchConfig, "task_api_key">> & {
    task_base_url_redacted?: boolean;
    task_base_url_reenter?: boolean;
    task_api_key_set?: boolean;
  };
}

export interface Preview {
  preflight: { ok: boolean; error?: string; detail?: string; warning?: string };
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

export interface LaunchResponse { run_id?: string; argv?: string[]; }
export interface LaunchLog { text?: string; truncated?: boolean; }

const methodLabels: Record<string, string> = {
  ahe: "AHE", dgm: "DGM", gepa: "GEPA", adas: "ADAS", ace: "ACE", skillopt: "SkillOpt",
  opro: "OPRO", meta_harness: "Meta-Harness", evo_harness: "Evo-Harness", evoprompt: "EvoPrompt",
  arbor: "Arbor", darwinx: "DarwinX", modular_rsi: "Modular RSI", dream_rsi: "Dream-RSI",
  harnessx: "HarnessX", hyperagents: "HyperAgents", lightrsi: "LightRSI", rrsi: "RRSI",
  sica_ci: "SICA", tthe: "TTHE", noop: "No-op", raise_step_cap: "Raise step cap", llm_improver: "LLM Improver",
};

export function labelMethod(name: string) {
  if (name.startsWith("custom:")) return name.slice(7);
  return Object.hasOwn(methodLabels, name) ? methodLabels[name] : name;
}

export function listedMethods(catalogue: Catalogue) {
  return (catalogue.methods ?? []).filter(({ name }) => !["a", "b", "echo_base", "none"].includes(name));
}

export function initialConfig(catalogue: Catalogue, candidate: string | null): LaunchConfig {
  const defaults = catalogue.defaults ?? {};
  const personal = catalogue.candidates?.some(({ name }) => name === candidate);
  const harness = personal ? "candidate:" + candidate : defaults.harness || catalogue.harnesses[0] || "";
  const backend = defaults.task_backend === "openai" ? "openai" : "mock";
  return {
    dataset: defaults.dataset || catalogue.datasets[0]?.name || "",
    harness,
    harness_mode: catalogue.installations?.[harness]?.default_mode || "",
    harness_version: "",
    task_backend: backend,
    task_model: backend === "mock" ? "mock" : defaults.task_model ?? "",
    task_base_url: defaults.task_base_url ?? "",
    task_api_key: "",
    method: "none",
    improver: defaults.improver || catalogue.improvers?.find(({ kind }) => kind === "cli")?.name || "",
    improver_model: "",
    rounds: 0,
    jobs: 1,
    trials: 1,
    sampling: "all",
  };
}

export function editorOptions(catalogue: Catalogue, config: LaunchConfig) {
  const single = config.rounds === 0 || config.method === "none";
  const selfContained = config.method.startsWith("custom:") ||
    catalogue.methods?.some(({ name, self_contained }) => name === config.method && self_contained);
  const choices = (catalogue.improvers ?? []).filter(({ kind }) => kind === "cli");
  const allowNone = single || Boolean(selfContained);
  const valid = choices.some(({ name }) => name === config.improver) || (allowNone && config.improver === "none");
  const fallback = choices.find(({ name }) => name === catalogue.defaults?.improver)?.name ||
    choices[0]?.name || (allowNone ? "none" : "");
  const selected = single ? "none" : valid ? config.improver : fallback;
  return { choices, allowNone, selected, single };
}

export const counts = [
  { key: "rounds", en: "Improvement rounds", zh: "改进轮数", min: 0, max: 20 },
  { key: "jobs", en: "Concurrent jobs", zh: "并发作业", min: 1, max: 64 },
  { key: "trials", en: "Trials per task", zh: "每题试跑次数", min: 1, max: 3 },
] as const;

export function invalidCounts(config: LaunchConfig) {
  return counts.filter(({ key, min, max }) => {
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
    rounds: editor.single ? 0 : config.rounds,
    improver: editor.selected,
    improver_model: editor.selected === "none" ? "" : config.improver_model,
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
  const candidate = fields.harness.startsWith("candidate:");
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
