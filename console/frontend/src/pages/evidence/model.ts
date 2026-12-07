import { asRecord } from "../../core/http";

export const MAX_EXPORT_REQUEST_BYTES = 1024 * 1024;
const JSON_PREFIX = '{"manifest":';
const JSON_SUFFIX = "}";

export const MAX_DRAFT_FILE_BYTES = MAX_EXPORT_REQUEST_BYTES - JSON_PREFIX.length - JSON_SUFFIX.length;

export interface EvidenceRound {
  round: number;
  score: number | null;
  scoreKind: string | null;
}

export interface EvidenceRun {
  id: string;
  status: string;
  rounds: EvidenceRound[];
}

export interface Selection {
  run: string;
  round: string;
}

export interface ConcernDraft {
  key: number;
  id: string;
  concern: string;
  status: "measured" | "unmeasured";
  reason: string;
  result: Selection;
  baseline: Selection;
}

export interface EvidenceForm {
  submission: Selection;
  rule: string;
  budgetRounds: string;
  budgetTrials: string;
  budgetSource: string;
}

interface Point {
  run_id: string;
  round: number;
}

interface MeasuredRequest {
  id: string;
  concern: string;
  runs: string[];
  result: Point & { metric: "score" };
  vs_baseline?: { baseline_run: string; baseline_round: number };
}

interface UnmeasuredRequest {
  id: string;
  concern: string;
  status: "unmeasured";
  reason: string;
  runs: [];
}

export interface EvidenceManifest {
  schema: "harnessgrad.evidence.v1";
  submission: Point;
  requests: (MeasuredRequest | UnmeasuredRequest)[];
  attempts: [];
  selection: { reported: Point; rule: string; rejected: [] };
  budget: { rounds: number; trials: number; source: string };
}

export const EMPTY_SELECTION: Selection = { run: "", round: "" };

export function newConcern(key: number, result = EMPTY_SELECTION): ConcernDraft {
  return { key, id: "", concern: "", status: "measured", reason: "", result, baseline: EMPTY_SELECTION };
}

export function errorCode(payload: unknown): string | undefined {
  const code = asRecord(payload)?.error;
  return typeof code === "string" ? code : undefined;
}

export function parseCatalog(value: unknown): EvidenceRun[] {
  const catalog = asRecord(value);
  const scope = asRecord(catalog?.scope);
  if (
    !catalog || !Array.isArray(catalog.runs) ||
    scope?.kind !== "configured_runs_root" || scope.run_count !== catalog.runs.length
  ) {
    throw new Error("Invalid evidence catalog");
  }

  const runIds = new Set<string>();
  return catalog.runs.map((rawRun: unknown) => {
    const run = asRecord(rawRun);
    if (
      !run || typeof run.run_id !== "string" || !run.run_id ||
      runIds.has(run.run_id) || typeof run.status !== "string" || !Array.isArray(run.rounds)
    ) {
      throw new Error("Invalid evidence run");
    }
    runIds.add(run.run_id);

    const seen = new Set<number>();
    const rounds = run.rounds.map((rawPoint: unknown) => {
      const point = asRecord(rawPoint);
      if (
        !point || typeof point.round !== "number" || !Number.isSafeInteger(point.round) ||
        point.round < 0 || seen.has(point.round)
      ) {
        throw new Error("Invalid evidence round");
      }
      seen.add(point.round);
      return {
        round: point.round,
        score: typeof point.score === "number" && Number.isFinite(point.score) ? point.score : null,
        scoreKind: typeof point.score_kind === "string" ? point.score_kind : null,
      };
    });
    return { id: run.run_id, status: run.status, rounds };
  });
}

export function bookmarkedSelection(runs: EvidenceRun[], search: string): Selection {
  const params = new URLSearchParams(search);
  const run = runs.find((candidate) => candidate.id === params.get("run"));
  if (!run) return EMPTY_SELECTION;
  const round = params.get("round") ?? "";
  return { run: run.id, round: run.rounds.some((point) => String(point.round) === round) ? round : "" };
}

function selectedPoint(runs: EvidenceRun[], selection: Selection): Point {
  const run = runs.find((candidate) => candidate.id === selection.run);
  const round = run?.rounds.find((point) => String(point.round) === selection.round);
  if (!run || !round) throw new Error("Unknown evidence round");
  return { run_id: run.id, round: round.round };
}

function integer(value: string, minimum: number): number {
  const count = Number(value);
  if (!value.trim() || !Number.isSafeInteger(count) || count < minimum) throw new Error("Invalid budget");
  return count;
}

export function makeManifest(runs: EvidenceRun[], form: EvidenceForm, concerns: ConcernDraft[]): EvidenceManifest {
  const submission = selectedPoint(runs, form.submission);
  const rule = form.rule.trim();
  const source = form.budgetSource.trim();
  if (!rule || !source || !concerns.length) throw new Error("Incomplete evidence draft");

  const requests = concerns.map((draft): MeasuredRequest | UnmeasuredRequest => {
    const id = draft.id.trim();
    const concern = draft.concern.trim();
    if (!id || !concern) throw new Error("Incomplete concern");
    if (draft.status === "unmeasured") {
      const reason = draft.reason.trim();
      if (!reason) throw new Error("Missing unmeasured reason");
      return { id, concern, status: "unmeasured", runs: [], reason };
    }

    const result = selectedPoint(runs, draft.result);
    const request: MeasuredRequest = {
      id, concern, runs: [result.run_id], result: { ...result, metric: "score" },
    };
    if (draft.baseline.run) {
      const baseline = selectedPoint(runs, draft.baseline);
      request.runs = [...new Set([baseline.run_id, result.run_id])];
      request.vs_baseline = { baseline_run: baseline.run_id, baseline_round: baseline.round };
    }
    return request;
  });

  return {
    schema: "harnessgrad.evidence.v1",
    submission,
    requests,
    attempts: [],
    selection: { reported: submission, rule, rejected: [] },
    budget: { rounds: integer(form.budgetRounds, 0), trials: integer(form.budgetTrials, 1), source },
  };
}

export function advancedRequestBody(draft: string): string {
  if (!asRecord(JSON.parse(draft))) throw new Error("Invalid author manifest");
  // Preserve duplicate keys for the server's strict JSON parser to reject.
  return JSON_PREFIX + draft + JSON_SUFFIX;
}
