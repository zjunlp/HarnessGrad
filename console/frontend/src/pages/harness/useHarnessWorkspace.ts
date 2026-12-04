import { useCallback, useEffect, useRef, useState } from "react";
import { confirmDiscard } from "../../core/confirmation";
import { getJson, postJson } from "../../core/http";
import { navigate, useConsoleLocation, useNavigationGuard } from "../../core/navigation";
import { useI18n } from "../../core/preferences";
import { errorText, initialSource, loadCatalogue, readFile, sourceRound,
  type Catalogue, type Document, type FileSelection, type HistoryRound, type Source } from "./model";

export function isEditable(document: Document | null) {
  return Boolean(document?.path && !document.truncated && document.source.kind !== "builtin");
}

type Receipt = { candidate: string; trial?: string };

export function useHarnessWorkspace() {
  const { t } = useI18n();
  const location = useConsoleLocation();
  const routeKey = location.pathname + location.search;
  const seenRoute = useRef<string | null>(null);
  const alive = useRef(false);
  const skipGuard = useRef(false);
  const read = useRef<AbortController | null>(null);
  const revision = useRef(0);
  const requestedCatalogue = useRef(0);
  const appliedCatalogue = useRef(0);
  const current = useRef<Document | null>(null);
  const copyInFlight = useRef(false);
  const saveInFlight = useRef(false);
  const [editor, setEditor] = useState<Document | null>(null);
  const [catalogue, setCatalogue] = useState<Catalogue | null>(null);
  const [loading, setLoading] = useState(false);
  const [copying, setCopying] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [selection, setSelection] = useState<FileSelection | null>(null);
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [history, setHistory] = useState<{ source: string; rows: HistoryRound[]; error?: string } | null>(null);

  const dirty = editor !== null && editor.text !== editor.clean;
  const leaveMessage = useCallback(() => {
    const document = current.current;
    return skipGuard.current || !document || document.text === document.clean
      ? null : t("Discard the unsaved changes to this file?", "要放弃此文件未保存的修改吗？");
  }, [t]);
  useNavigationGuard(dirty ? leaveMessage : null);

  const refreshCatalogue = useCallback(async (signal?: AbortSignal) => {
    const request = ++requestedCatalogue.current;
    const result = await loadCatalogue(signal);
    if (alive.current && !signal?.aborted && request > appliedCatalogue.current) {
      appliedCatalogue.current = request;
      setCatalogue(result);
    }
    return result;
  }, []);

  useEffect(() => {
    const request = new AbortController();
    alive.current = true;
    refreshCatalogue(request.signal).catch((failure) => {
      if (!request.signal.aborted) setError(errorText(failure));
    });
    return () => {
      alive.current = false;
      request.abort();
      read.current?.abort();
    };
  }, [refreshCatalogue]);

  function publish(document: Document) {
    current.current = document;
    setEditor(document);
  }

  async function checkDiscard() {
    const message = leaveMessage();
    if (!message) return true;
    const document = current.current;
    return await confirmDiscard(message) && alive.current && current.current === document;
  }

  async function openFile(source: Source, path: string | null, approved = false): Promise<boolean> {
    if (current.current?.source.id === source.id && current.current.path === path) {
      if (read.current) {
        ++revision.current;
        read.current.abort();
        read.current = null;
        setLoading(false);
        setError("");
      }
      return true;
    }
    if (!approved && !await checkDiscard()) return false;
    read.current?.abort();
    const request = new AbortController();
    read.current = request;
    const id = ++revision.current;
    setLoading(true);
    setError("");
    try {
      const result = path ? await readFile(source, path, request.signal) : { text: "", truncated: false };
      if (request.signal.aborted || !alive.current || id !== revision.current) return false;
      publish({ id, source, path, initial: result.text, text: result.text, clean: result.text, truncated: result.truncated });
      setSelection(null);
      return true;
    } catch (failure) {
      if (!request.signal.aborted && alive.current && id === revision.current) setError(errorText(failure));
      return false;
    } finally {
      if (read.current === request) {
        read.current = null;
        if (alive.current) setLoading(false);
      }
    }
  }

  useEffect(() => {
    if (!catalogue || seenRoute.current === routeKey) return;
    seenRoute.current = routeKey;
    const source = initialSource(catalogue, location.searchParams.get("candidate"));
    if (source) void openFile(source, source.files[0] ?? null, true);
  }, [catalogue, routeKey]);

  const historySource = editor?.source;
  const activeHistory = history?.source === historySource?.id ? history : null;
  useEffect(() => {
    const provenance = historySource && sourceRound(historySource);
    if (!provenance) return;
    const request = new AbortController();
    const { run, round } = provenance;
    getJson<{ rounds?: HistoryRound[] }>(`/api/runs/${encodeURIComponent(run)}/history?to=${round}`, { signal: request.signal })
      .then((result) => {
        if (!request.signal.aborted) setHistory({ source: historySource.id, rows: result.rounds ?? [] });
      })
      .catch((failure) => {
        if (!request.signal.aborted) setHistory({ source: historySource.id, rows: [], error: errorText(failure) });
      });
    return () => request.abort();
  }, [historySource?.id]);

  function changeText(id: number, text: string) {
    const document = current.current;
    if (!document || document.id !== id || document.text === text || read.current || copyInFlight.current) return;
    ++revision.current;
    publish({ ...document, text });
  }

  function changeSelection(id: number, range: FileSelection | null) {
    if (current.current?.id === id) setSelection(range);
  }

  function chooseSource(source: Source) {
    if (copyInFlight.current) return Promise.resolve(false);
    const document = current.current;
    const path = document?.source.id === source.id ? document.path : source.files[0] ?? null;
    return openFile(source, path);
  }

  function chooseFile(path: string) {
    const document = current.current;
    if (document && !copyInFlight.current) void openFile(document.source, path);
  }

  async function save(name: string) {
    const document = current.current;
    if (!document?.path || !isEditable(document) || read.current || copyInFlight.current || saveInFlight.current) return;
    const version = revision.current;
    saveInFlight.current = true;
    setSaving(true);
    setError("");
    try {
      const saved = await postJson<Receipt>("/api/harness/save", {
        name,
        from: document.source.kind === "candidate" ? document.source.name : "",
        files: { [document.path]: document.text },
      });
      if (!alive.current) return;
      setReceipt({ candidate: saved.candidate ?? name, trial: saved.trial });
      if (version === revision.current) publish({ ...document, clean: document.text });
      const next = await refreshCatalogue();
      const source = next.candidates.find((entry) => entry.name === (saved.candidate ?? name));
      if (source && alive.current && version === revision.current) {
        await openFile(source, source.files.includes(document.path) ? document.path : source.files[0] ?? null, true);
      }
    } catch (failure) {
      if (alive.current) setError(errorText(failure));
    } finally {
      saveInFlight.current = false;
      if (alive.current) setSaving(false);
    }
  }

  async function copyRound(run: string, round: number): Promise<boolean> {
    if (copyInFlight.current || !await checkDiscard() || copyInFlight.current) return false;
    read.current?.abort();
    read.current = null;
    ++revision.current;
    copyInFlight.current = true;
    setLoading(false);
    setCopying(true);
    setError("");
    try {
      const { candidate } = await postJson<Receipt>("/api/harness/from-round", { run, round });
      if (!alive.current) return false;
      const next = await refreshCatalogue();
      if (!alive.current) return false;
      const source = next.candidates.find((entry) => entry.name === candidate);
      if (!source) throw new Error(t("The copied candidate did not appear in the version list.", "候选已复制，但版本列表尚未显示该候选。"));
      const query = new URLSearchParams();
      query.set("candidate", candidate);
      const href = `/harness.html?${query}`;
      skipGuard.current = true;
      if (href === routeKey) return await openFile(source, source.files[0] ?? null, true);
      return await navigate(href);
    } catch (failure) {
      if (alive.current) setError(errorText(failure));
      return false;
    } finally {
      skipGuard.current = false;
      copyInFlight.current = false;
      if (alive.current) setCopying(false);
    }
  }

  async function assistantCandidate(name: string, from: Source, version: number) {
    if (!alive.current) return;
    try {
      const next = await refreshCatalogue();
      const document = current.current;
      const source = next.candidates.find((entry) => entry.name === name);
      if (!document || document.source.id !== from.id || version !== revision.current ||
          document.text !== document.clean || !source || !alive.current) return;
      const path = document.path && source.files.includes(document.path) ? document.path : source.files[0] ?? null;
      await openFile(source, path, true);
    } catch (failure) {
      if (alive.current && revision.current === version) setError(errorText(failure));
    }
  }

  return {
    catalogue, editor, selection, changeSelection, changeText, chooseSource, chooseFile, copyRound,
    saving, loading, copying, error, dirty, save, receipt, assistantCandidate, revision: revision.current,
    history: activeHistory?.rows ?? [],
    historyLoading: Boolean(historySource && sourceRound(historySource) && !activeHistory),
    historyError: activeHistory?.error ?? "",
  };
}
