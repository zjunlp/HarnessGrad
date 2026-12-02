import { useEffect, useId, useRef, useState, type ChangeEvent, type FormEvent, type ReactNode } from "react";
import Select from "../../components/Select";
import { ApiError, getJson } from "../../core/http";
import { useConsoleLocation } from "../../core/navigation";
import { useI18n } from "../../core/preferences";
import { copy, type EvidenceCopy } from "./copy";
import {
  advancedRequestBody,
  bookmarkedSelection,
  EMPTY_SELECTION,
  errorCode,
  makeManifest,
  MAX_DRAFT_FILE_BYTES,
  MAX_EXPORT_REQUEST_BYTES,
  newConcern,
  parseCatalog,
  type ConcernDraft,
  type EvidenceForm,
  type EvidenceRun,
  type Selection,
} from "./model";

type Catalog =
  | { state: "loading" }
  | { state: "error"; message: "catalogError" | "limit" }
  | { state: "ready"; runs: EvidenceRun[] };

const EXPORT_ERRORS: ReadonlyMap<string, keyof EvidenceCopy> = new Map([
  ["evidence-limit-exceeded", "limit"],
  ["evidence-busy", "busy"],
  ["invalid-manifest", "invalid"],
  ["evidence-unavailable", "unavailable"],
]);

const EMPTY_FORM: EvidenceForm = {
  submission: EMPTY_SELECTION, rule: "", budgetRounds: "", budgetTrials: "", budgetSource: "",
};

function Field({ label, children, wide = false, htmlFor }: {
  label: string; children: ReactNode; wide?: boolean; htmlFor?: string;
}) {
  const className = `grid min-w-0 gap-1.5${wide ? " sm:col-span-2" : ""}`;
  if (htmlFor) return (
    <div className={className}>
      <label className="font-medium" htmlFor={htmlFor}>{label}</label>
      {children}
    </div>
  );
  return (
    <label className={className}>
      <span className="font-medium">{label}</span>
      {children}
    </label>
  );
}

function labelOf(labels: ReadonlyMap<string, string>, value: string): string {
  return labels.get(value) ?? value;
}

function RoundPicker({
  runs, value, onChange, t, format, runLabel, roundLabel, runId, roundId, runClass, roundClass, optional = false,
}: {
  runs: EvidenceRun[];
  value: Selection;
  onChange: (selection: Selection) => void;
  t: EvidenceCopy;
  format: Intl.NumberFormat;
  runLabel: string;
  roundLabel: string;
  runId?: string;
  roundId?: string;
  runClass?: string;
  roundClass?: string;
  optional?: boolean;
}) {
  const pickerId = useId();
  const runFieldId = runId ?? `${pickerId}-run`;
  const roundFieldId = roundId ?? `${pickerId}-round`;
  const run = runs.find((candidate) => candidate.id === value.run);
  const scoreKinds = new Map([
    ["training", t.training], ["exam", t.exam], ["accuracy", t.accuracy], ["score", t.score],
    ["reward", t.reward], ["pass_rate", t.pass_rate],
  ]);

  return (
    <>
      <Field label={runLabel} htmlFor={runFieldId}>
        <Select
          id={runFieldId}
          className={`input w-full ${runClass ?? ""}`}
          aria-required={!optional}
          value={value.run}
          onValueChange={(run) => onChange({ run, round: "" })}
          options={[
            { value: "", label: optional ? t.none : t.choose },
            ...runs.map((item) => ({ value: item.id, label: item.id })),
          ]}
        />
      </Field>
      <Field label={roundLabel} htmlFor={roundFieldId}>
        <Select
          id={roundFieldId}
          className={`input w-full ${roundClass ?? ""}`}
          aria-required={!optional || Boolean(run)}
          value={value.round}
          disabled={!run}
          onValueChange={(round) => onChange({ run: value.run, round })}
          options={[
            { value: "", label: t.choose },
            ...(run?.rounds ?? []).map((point) => {
              const score = point.score === null ? "—" : format.format(point.score);
              const kind = point.scoreKind ? ` (${labelOf(scoreKinds, point.scoreKind)})` : "";
              return { value: point.round, label: `${point.round} · ${score}${kind}` };
            }),
          ]}
        />
      </Field>
    </>
  );
}

function ConcernFields({
  concern, runs, t, format, update, remove,
}: {
  concern: ConcernDraft;
  runs: EvidenceRun[];
  t: EvidenceCopy;
  format: Intl.NumberFormat;
  update: (patch: Partial<ConcernDraft>) => void;
  remove: () => void;
}) {
  const statusId = useId();
  return (
    <div className="concern grid gap-3 rounded-lg border border-[var(--n-200)] p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong>{t.concern}</strong>
        <button className="btn btn--sm" type="button" onClick={remove}>{t.remove}</button>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label={t.id}>
          <input className="input id w-full" value={concern.id} required
            onChange={(event) => update({ id: event.currentTarget.value })} />
        </Field>
        <Field label={t.status} htmlFor={statusId}>
          <Select id={statusId} className="input status w-full" value={concern.status}
            onValueChange={(status) => update({ status: status === "unmeasured" ? "unmeasured" : "measured" })}
            options={[
              { value: "measured", label: t.measured },
              { value: "unmeasured", label: t.unmeasured },
            ]} />
        </Field>
        <Field label={t.concern} wide>
          <textarea className="input concern-text min-h-20 w-full" value={concern.concern} required
            onChange={(event) => update({ concern: event.currentTarget.value })} />
        </Field>
        {concern.status === "unmeasured" ? (
          <Field label={t.reason} wide>
            <textarea className="input reason min-h-20 w-full" value={concern.reason} required
              onChange={(event) => update({ reason: event.currentTarget.value })} />
          </Field>
        ) : (
          <>
            <RoundPicker runs={runs} value={concern.result} onChange={(result) => update({ result })}
              {...{ t, format }} runLabel={t.resultRun} roundLabel={t.resultRound}
              runClass="result-run" roundClass="result-round" />
            <RoundPicker runs={runs} value={concern.baseline} onChange={(baseline) => update({ baseline })}
              {...{ t, format }} runLabel={t.baselineRun} roundLabel={t.baselineRound}
              runClass="baseline-run" roundClass="baseline-round" optional />
          </>
        )}
      </div>
    </div>
  );
}

async function downloadExport(response: Response, signal: AbortSignal) {
  const content = await response.blob();
  if (signal.aborted) return;
  const url = URL.createObjectURL(content);
  const link = document.createElement("a");
  link.href = url;
  link.download = "evidence-export.json";
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export default function EvidencePage() {
  const { language } = useI18n();
  const { search } = useConsoleLocation();
  const t = copy[language];
  const format = new Intl.NumberFormat(language, { maximumSignificantDigits: 6 });
  const [catalog, setCatalog] = useState<Catalog>({ state: "loading" });
  const [filter, setFilter] = useState("");
  const [form, setForm] = useState<EvidenceForm>(EMPTY_FORM);
  const [concerns, setConcerns] = useState<ConcernDraft[]>(() => [newConcern(0)]);
  const nextKey = useRef(1);
  const [json, setJson] = useState("");
  const [useJson, setUseJson] = useState(false);
  const [fileBusy, setFileBusy] = useState(false);
  const fileRevision = useRef(0);
  const exportRequest = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<keyof EvidenceCopy | null>(null);
  const runs = catalog.state === "ready" ? catalog.runs : [];

  useEffect(() => {
    document.title = `HarnessGrad · ${t.title}`;
  }, [t.title]);

  useEffect(() => {
    const controller = new AbortController();
    setCatalog({ state: "loading" });
    getJson<unknown>("/api/evidence/catalog", { signal: controller.signal })
      .then((payload) => {
        if (controller.signal.aborted) return;
        const runs = parseCatalog(payload);
        const selection = bookmarkedSelection(runs, search);
        setForm((previous) => ({ ...previous, submission: selection }));
        setConcerns((current) => current.map((concern, index) => index === 0 ? { ...concern, result: selection } : concern));
        setCatalog({ state: "ready", runs });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        const limit = error instanceof ApiError && errorCode(error.payload) === "evidence-limit-exceeded";
        setCatalog({ state: "error", message: limit ? "limit" : "catalogError" });
      });
    return () => controller.abort();
  }, [search]);

  useEffect(() => () => {
    fileRevision.current += 1;
    exportRequest.current?.abort();
  }, []);

  function updateForm(patch: Partial<EvidenceForm>) {
    setForm((previous) => ({ ...previous, ...patch }));
  }

  function addConcern() {
    const concern = newConcern(nextKey.current);
    nextKey.current += 1;
    setConcerns((previous) => [...previous, concern]);
  }

  function replaceJson(text: string) {
    fileRevision.current += 1;
    setFileBusy(false);
    setJson(text);
    setMessage(null);
  }

  function generate() {
    try {
      replaceJson(JSON.stringify(makeManifest(runs, form, concerns), null, 2));
    } catch {
      setMessage("bad");
    }
  }

  async function loadDraft(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    if (!file) return;
    const revision = ++fileRevision.current;
    if (file.size > MAX_DRAFT_FILE_BYTES) {
      setFileBusy(false);
      setMessage("tooLarge");
      return;
    }

    setFileBusy(true);
    try {
      const text = await file.text();
      if (revision !== fileRevision.current) return;
      advancedRequestBody(text);
      setJson(text);
      setUseJson(true);
      setMessage(null);
    } catch {
      if (revision === fileRevision.current) setMessage("jsonError");
    } finally {
      if (revision === fileRevision.current) setFileBusy(false);
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (exportRequest.current || fileBusy) return;
    if (catalog.state !== "ready") {
      setMessage("catalogError");
      return;
    }

    let body: string;
    try {
      body = useJson
        ? advancedRequestBody(json)
        : JSON.stringify({ manifest: makeManifest(catalog.runs, form, concerns) });
    } catch {
      setMessage(useJson ? "jsonError" : "bad");
      return;
    }
    if (new TextEncoder().encode(body).length > MAX_EXPORT_REQUEST_BYTES) {
      setMessage("tooLarge");
      return;
    }

    const controller = new AbortController();
    exportRequest.current = controller;
    setBusy(true);
    setMessage("working");
    try {
      const response = await fetch("/api/evidence/export", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
        signal: controller.signal,
      });
      if (!response.ok) {
        const payload: unknown = await response.json().catch(() => null);
        if (!controller.signal.aborted) setMessage(EXPORT_ERRORS.get(errorCode(payload) ?? "") ?? "unavailable");
        return;
      }
      await downloadExport(response, controller.signal);
      if (!controller.signal.aborted) setMessage("success");
    } catch {
      if (!controller.signal.aborted) setMessage("network");
    } finally {
      exportRequest.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  const statusLabels = new Map([
    ["measured", t.measured], ["failed", t.failed], ["stopped", t.stopped],
    ["invalid", t.invalidStatus], ["unmeasured", t.unmeasured],
  ]);
  const query = filter.trim().toLocaleLowerCase();
  const visibleRuns = query ? runs.filter((run) => run.id.toLocaleLowerCase().includes(query)) : runs;
  const scope = catalog.state === "ready"
    ? `${t.count}: ${runs.length}.`
    : catalog.state === "error" ? t[catalog.message] : t.loading;

  return (
    <div className="evidence-page mx-auto grid w-full max-w-5xl gap-4 p-5">
      <header className="grid gap-2">
        <h1 className="text-xl font-semibold">{t.title}</h1>
        <p className="text-[var(--n-600)]">{t.intro}</p>
      </header>
      <section className="card grid gap-3 p-4">
        <div className="grid gap-1 text-[var(--n-600)]">
          <p>{t.scope}</p>
          <div id="scope" role="status" className="h-[2lh] overflow-auto">{scope}</div>
        </div>
        <label className="grid max-w-sm gap-1.5">
          <span>{t.filter}</span>
          <input type="search" className="input" value={filter} disabled={!runs.length}
            onChange={(event) => setFilter(event.currentTarget.value)} />
        </label>
        <div id="catalog" role="region" aria-label={t.count} aria-busy={catalog.state === "loading"} tabIndex={0}
          className="flex h-24 content-start flex-wrap gap-2 overflow-auto">
          {visibleRuns.map((run) => (
            <span className="rounded border border-[var(--n-200)] px-2 py-1 break-all" key={run.id}>
              {`${run.id} · ${labelOf(statusLabels, run.status)} · ${run.rounds.length} ${t.round}`}
            </span>
          ))}
          {catalog.state === "ready" && !visibleRuns.length && (runs.length ? t.noMatches : t.empty)}
        </div>
      </section>
      <form id="form" className="grid min-w-0 gap-4" noValidate onSubmit={submit}>
        <section className="card grid gap-3 p-4">
          <h2 className="font-semibold">{t.reported}</h2>
          <div className="grid gap-3 sm:grid-cols-2">
            <RoundPicker
              runs={runs} value={form.submission} onChange={(submission) => updateForm({ submission })}
              {...{ t, format }} runLabel={t.run} roundLabel={t.round}
              runId="submission-run" roundId="submission-round"
            />
            <Field label={t.rule} wide>
              <textarea id="rule" className="input min-h-20 w-full" value={form.rule} required
                onChange={(event) => updateForm({ rule: event.currentTarget.value })} />
            </Field>
            <Field label={t.budgetRounds}>
              <input id="budget-rounds" className="input w-full" type="number" min="0" step="1"
                value={form.budgetRounds} required onChange={(event) => updateForm({ budgetRounds: event.currentTarget.value })} />
            </Field>
            <Field label={t.budgetTrials}>
              <input id="budget-trials" className="input w-full" type="number" min="1" step="1"
                value={form.budgetTrials} required onChange={(event) => updateForm({ budgetTrials: event.currentTarget.value })} />
            </Field>
            <Field label={t.budgetSource} wide>
              <input id="budget-source" className="input w-full" value={form.budgetSource} required
                onChange={(event) => updateForm({ budgetSource: event.currentTarget.value })} />
            </Field>
          </div>
        </section>
        <section className="card grid gap-3 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="font-semibold">{t.concerns}</h2>
            <button className="btn btn--sm" id="add" type="button" onClick={addConcern}>{t.add}</button>
          </div>
          <div id="concerns" className="grid gap-3">
            {concerns.map((concern) => (
              <ConcernFields key={concern.key} {...{ concern, runs, t, format }}
                update={(patch) => setConcerns((rows) => rows.map((row) => row.key === concern.key ? { ...row, ...patch } : row))}
                remove={() => setConcerns((rows) => rows.filter((row) => row.key !== concern.key))} />
            ))}
          </div>
        </section>
        <details className="card">
          <summary className="cursor-pointer p-4 font-semibold">{t.advanced}</summary>
          <div className="grid gap-3 px-4 pb-4">
            <p className="text-[var(--n-600)]">{t.advancedHint}</p>
            <div className="flex flex-wrap gap-2">
              <button type="button" className="btn" id="generate" onClick={generate}>{t.generate}</button>
              <label className="btn relative cursor-pointer focus-within:outline-2 focus-within:outline-[var(--accent)]">
                <span>{t.load}</span>
                <input type="file" className="sr-only" id="load" accept="application/json,.json" onChange={loadDraft} />
              </label>
            </div>
            <textarea id="json" className="input min-h-56 w-full font-mono" spellCheck={false}
              aria-label={t.jsonLabel} value={json} onChange={(event) => replaceJson(event.currentTarget.value)} />
            <label className="flex items-center gap-2">
              <input type="checkbox" id="use-json" checked={useJson}
                onChange={(event) => setUseJson(event.currentTarget.checked)} />
              <span>{t.useJson}</span>
            </label>
          </div>
        </details>
        <p className="rounded border border-[var(--n-200)] p-3 text-[var(--n-600)]">{t.privacy}</p>
        <div className="flex flex-wrap items-center gap-3">
          <button className="btn btn--primary" id="export" type="submit" disabled={busy || fileBusy}>{t.download}</button>
          <span id="message" className="break-words" role="alert">{message ? t[message] : ""}</span>
        </div>
      </form>
    </div>
  );
}
