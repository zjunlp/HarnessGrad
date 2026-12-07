import { useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import PageHeader from "../../components/primitives/PageHeader";
import StickyFormLayout from "../../components/patterns/StickyFormLayout";
import { ApiError } from "../../core/http";
import { useConsoleLocation, useNavigationGuard } from "../../core/navigation";
import { useI18n } from "../../core/preferences";
import { useResource } from "../../core/resources";
import { copy, type EvidenceCopy } from "./copy";
import EvidenceCatalog, { type Catalog } from "./EvidenceCatalog";
import { ConcernFields, Field, RoundPicker } from "./EvidenceFields";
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
} from "./model";

const EXPORT_ERRORS: ReadonlyMap<string, keyof EvidenceCopy> = new Map([
  ["evidence-limit-exceeded", "limit"],
  ["evidence-busy", "busy"],
  ["invalid-manifest", "invalid"],
  ["evidence-unavailable", "unavailable"],
]);

const EMPTY_RUNS: EvidenceRun[] = [];
const EMPTY_FORM: EvidenceForm = {
  submission: EMPTY_SELECTION, rule: "", budgetRounds: "", budgetTrials: "", budgetSource: "",
};

function draftSignature(form: EvidenceForm, concerns: ConcernDraft[], json: string, useJson: boolean) {
  return JSON.stringify([form, concerns, json, useJson]);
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
  const catalogResource = useResource<unknown>("/api/evidence/catalog");
  const catalog = useMemo<Catalog>(() => {
    if (catalogResource.error) {
      const limit = catalogResource.error instanceof ApiError &&
        errorCode(catalogResource.error.payload) === "evidence-limit-exceeded";
      return { state: "error", message: limit ? "limit" : "catalogError" };
    }
    if (catalogResource.data === undefined) return { state: "loading" };
    try {
      return { state: "ready", runs: parseCatalog(catalogResource.data) };
    } catch {
      return { state: "error", message: "catalogError" };
    }
  }, [catalogResource.data, catalogResource.error]);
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
  const runs = catalog.state === "ready" ? catalog.runs : EMPTY_RUNS;
  const selection = useMemo(() => bookmarkedSelection(runs, search), [runs, search]);
  const [savedDraft, setSavedDraft] = useState<string | null>(null);
  const draft = draftSignature(form, concerns, json, useJson);
  const initialDraft = draftSignature({ ...EMPTY_FORM, submission: selection }, [newConcern(0, selection)], "", false);
  useNavigationGuard(draft !== (savedDraft ?? initialDraft) || busy || fileBusy
    ? () => t.discard
    : null);

  useEffect(() => {
    document.title = `HarnessGrad · ${t.title}`;
  }, [t.title]);

  useEffect(() => {
    if (catalog.state !== "ready") return;
    setForm((previous) => ({ ...previous, submission: selection }));
    setConcerns((current) => current.map((concern, index) => index === 0 ? { ...concern, result: selection } : concern));
  }, [catalog, selection]);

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
      if (!controller.signal.aborted) {
        setSavedDraft(draft);
        setMessage("success");
      }
    } catch {
      if (!controller.signal.aborted) setMessage("network");
    } finally {
      exportRequest.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  return (
    <div className="page page--centered evidence-page">
      <PageHeader title={t.title} subtitle={t.intro} />
      <StickyFormLayout sidebarLabel="evidence-export-title" sidebar={
        <section className="card grid gap-3 p-4">
          <h2 id="evidence-export-title">{t.preview}</h2>
          {useJson ? <p className="text-sm text-muted">{t.useJson}</p> : (
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm">
              <dt className="text-xs text-muted">{t.run}</dt><dd className="break-all font-medium">{form.submission.run || "—"}</dd>
              <dt className="text-xs text-muted">{t.round}</dt><dd className="tabular-nums">{form.submission.round || "—"}</dd>
              <dt className="text-xs text-muted">{t.concerns}</dt><dd className="tabular-nums">{concerns.length}</dd>
            </dl>
          )}
          <div className="flex flex-wrap items-center gap-3">
            <button className="btn btn--primary" id="export" type="submit" form="form" disabled={busy || fileBusy}>{t.download}</button>
            <span id="message" className={"break-words text-xs " + (
              message === "success" ? "text-ok" : message === "working" ? "text-muted" : "text-bad"
            )} role={message === "success" || message === "working" ? "status" : "alert"}>{message ? t[message] : ""}</span>
          </div>
          <p className="text-xs text-muted">{t.privacy}</p>
        </section>
      }>
        <EvidenceCatalog {...{ catalog, t }} retry={catalogResource.refresh} />
        <form id="form" className="grid min-w-0 gap-4" noValidate onSubmit={submit}>
          <section className="card grid gap-3 p-4">
            <h2 className="font-semibold">{t.reported}</h2>
            <div className="grid gap-3 sm:grid-cols-2">
              <RoundPicker
                runs={runs} value={form.submission} onChange={(submission) => updateForm({ submission })}
                {...{ t, format }} runLabel={t.run} roundLabel={t.round}
                runId="submission-run" roundId="submission-round"
              />
              <Field label={t.rule} required wide>
                <textarea id="rule" className="input min-h-20 w-full" value={form.rule} required
                  onChange={(event) => updateForm({ rule: event.currentTarget.value })} />
              </Field>
              <Field label={t.budgetRounds} required>
                <input id="budget-rounds" className="input w-full" type="number" min="0" step="1"
                  value={form.budgetRounds} required onChange={(event) => updateForm({ budgetRounds: event.currentTarget.value })} />
              </Field>
              <Field label={t.budgetTrials} required>
                <input id="budget-trials" className="input w-full" type="number" min="1" step="1"
                  value={form.budgetTrials} required onChange={(event) => updateForm({ budgetTrials: event.currentTarget.value })} />
              </Field>
              <Field label={t.budgetSource} required wide>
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
              <p className="text-muted">{t.advancedHint}</p>
              <div className="flex flex-wrap gap-2">
                <button type="button" className="btn" id="generate" onClick={generate}>{t.generate}</button>
                <label className="btn relative cursor-pointer focus-within:outline-2 focus-within:outline-accent">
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
        </form>
      </StickyFormLayout>
    </div>
  );
}
