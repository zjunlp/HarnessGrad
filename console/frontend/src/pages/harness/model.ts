import { ApiError, getJson } from "../../core/http";
import type { RunRow, Translate } from "../observability/model";
import type { Version } from "../observability/LibraryDetails";
import { versionTitle } from "../observability/versionLabels";

export type Source = {
  id: string;
  label: string;
  kind: "candidate" | "loop" | "builtin" | "library";
  version?: Version;
  library?: string;
  endpoint?: string;
  files: string[];
  name: string;
  snapshot?: string;
};
export type RunSource = RunRow;

export function sourceName(source: Source, t: Translate) {
  return source.version ? source.library + " / " + versionTitle(source.version, t) : source.label;
}

export async function openLibrary(source: Source, signal: AbortSignal): Promise<Source> {
  if (!source.endpoint || !source.version) throw new Error("Invalid version");
  const snapshot = await getJson<{ files: BaseFile[]; manifest?: { entrypoint?: string; name?: string } }>(source.endpoint, { signal });
  const entry = snapshot.manifest?.entrypoint;
  const files = snapshot.files.map(f => f.path).filter(path => /\.(py|json|md|txt|lock|toml|ya?ml|[cm]?[jt]sx?|sh)$/i.test(path));
  if (entry && files.includes(entry)) files.unshift(...files.splice(files.indexOf(entry), 1));
  const stem = snapshot.manifest?.name?.replace(/[^A-Za-z0-9._-]+/g, "-") || "harness";
  return { ...source, files, name: stem + "-" + source.version?.number };
}
export type Catalogue = { candidates: Source[]; builtins: Source[]; runs: RunSource[] };

type CandidateRow = {
  dir: string;
  files?: string[];
  mtime?: number;
  source?: string;
  from?: string;
};
type BaseFile = { path: string };
type BaseRow = { name: string; path: string; files?: BaseFile[]; manifest?: { entrypoint?: string } };

const editableFile = /\.(py|json|md|txt)$/i;

export async function loadCatalogue(signal?: AbortSignal): Promise<Catalogue> {
  const options = { signal };
  const [candidates, base, baselines, runs] = await Promise.all([
    getJson<{ rows?: CandidateRow[] }>("/api/harness/candidates", options),
    getJson<{ files?: BaseFile[] }>("/api/base", options),
    getJson<{ rows?: BaseRow[] }>("/api/base-harnesses", options).catch(() => ({ rows: [] })),
    getJson<{ rows?: RunSource[] }>("/api/runs", options).catch(() => ({ rows: [] })),
  ]);
  return {
    candidates: [...(candidates.rows ?? [])].sort((a, b) => (b.mtime ?? 0) - (a.mtime ?? 0)).map((row) => ({
      id: row.dir,
      label: row.dir,
      name: row.dir,
      kind: "candidate",
      files: (row.files ?? []).filter((file) => editableFile.test(file)),
      snapshot: row.source === "snapshot" ? row.from?.split("/").slice(-2).join("/") : undefined,
    })),
    builtins: [
      { id: "base:loop", name: "loop", label: "base_harness/loop", kind: "loop", files: (base.files ?? []).map(({ path }) => path) },
      ...(baselines.rows ?? [])
        .filter((row) => row.name !== "loop" && row.manifest?.entrypoint)
        .map((row): Source => ({
          id: `base:${row.name}`, name: row.name, label: row.path, kind: "builtin",
          files: (row.files ?? []).map(({ path }) => path),
        })),
    ],
    runs: (runs.rows ?? []).filter((run) => (run.rounds ?? 0) > 0),
  };
}

export function initialSource(catalogue: Catalogue, name: string | null): Source | undefined {
  return catalogue.candidates.find((source) => source.name === name)
    ?? (name === "base" ? catalogue.builtins[0] : catalogue.candidates[0] ?? catalogue.builtins[0]);
}

export type Document = {
  id: number;
  source: Source;
  path: string | null;
  initial: string;
  text: string;
  clean: string;
  truncated: boolean;
};

export async function readFile(source: Source, path: string, signal?: AbortSignal) {
  const params = new URLSearchParams({ path });
  let endpoint = "/api/base/file";
  if (source.kind === "library") {
    if (!source.endpoint) throw new Error("Invalid version");
    const preview = await getJson<{ text: string; unavailable?: string }>(
      source.endpoint + "?" + new URLSearchParams({ file: path }), { signal });
    if (preview.unavailable || typeof preview.text !== "string") throw new Error("Preview unavailable: " + path);
    return { text: preview.text, truncated: false };
  }
  if (source.kind === "candidate") {
    endpoint = "/api/harness/file";
    params.set("candidate", source.name);
  } else if (source.kind === "builtin") {
    endpoint = "/api/base-harness/file";
    params.set("name", source.name);
  }
  const payload = await getJson<{ text?: string; content?: string; truncated?: boolean; error?: string; detail?: string }>(`${endpoint}?${params}`, { signal });
  const text = payload.text ?? payload.content;
  if (typeof text !== "string") throw new Error(payload.detail ?? payload.error ?? path);
  return { text, truncated: Boolean(payload.truncated) };
}

export const candidateNamePattern = /^[A-Za-z0-9._-]{1,48}$/;

export function suggestedName(source: Source, candidates: Source[]): string {
  const stem = source.kind === "loop" ? "base" : source.name;
  const existing = new Set(candidates.map((candidate) => candidate.name));
  for (let copy = 1; copy <= existing.size + 1; copy += 1) {
    const suffix = copy === 1 ? "-copy" : `-copy${copy}`;
    const name = `${stem.slice(0, 48 - suffix.length)}${suffix}`;
    if (!existing.has(name)) return name;
  }
  return "";
}

export function errorText(error: unknown): string {
  if (error instanceof ApiError && error.payload && typeof error.payload === "object") {
    const payload = error.payload as Record<string, unknown>;
    const fields = [payload.error, payload.detail].filter((value) => typeof value === "string" && value);
    if (fields.length) return fields.join(" · ");
  }
  return error instanceof Error ? error.message : String(error);
}

export type ApiProblem = { error?: string; detail?: string };

export function requireResult<T extends ApiProblem>(payload: T): T {
  if (payload.error) throw new ApiError(200, payload);
  return payload;
}

export type FileSelection = { path: string; from: number; to: number };
export type HistoryRound = { round: number; files: string[]; added: number; removed: number; patch?: string };
export type Patch = { title: string; text: string };

export function sourceRound(source: Source): { run: string; round: number } | null {
  if (source.kind !== "candidate") return null;
  const match = /^(.*)-r(\d+)(?:-\d+)?$/.exec(source.name);
  return match ? { run: match[1], round: Number(match[2]) } : null;
}
