import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import {
  BookOpen,
  Check,
  Clock3,
  Download,
  FileText,
  Fingerprint,
  MessageSquarePlus,
  Search,
  Upload,
  X,
} from "lucide-react";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { downloadFile, type HostBridge } from "../result";
import {
  DOCUMENT_SIZE_LIMIT,
  MAX_DOCUMENTS,
  MAX_MATCHES,
  MAX_REVIEW_PAGES,
  documentFormat,
  documentPrompt,
  documentVersion,
  matchingAnchors,
  readReviewStatuses,
  readSources,
  sourceBytes,
  type DocumentSource,
  type EvidenceAnchor,
  type EvidenceMatch,
  type ReviewStatus,
} from "./model";

const PdfPage = lazy(() => import("./PdfPage"));

const exampleSources: DocumentSource[] = [
  {
    id: "field-note",
    name: "Harbor field note.md",
    format: "markdown",
    example: [
      "# Harbor field note",
      "",
      "## Observation window",
      "The example campaign observed three locations in Boston Harbor. All observation times are in UTC.",
      "",
      "## Coverage",
      "Two samples from the outer station are missing during the example observation window.",
      "Compare neighboring stations before interpreting any anomaly. Include an explicit coverage statement in the report.",
      "",
      "## Vertical reference",
      "The water levels use a synthetic local datum. These values are training examples for the interface.",
    ].join("\n"),
  },
  {
    id: "method-note",
    name: "Quality checklist.md",
    format: "markdown",
    example: [
      "# Quality checklist",
      "",
      "## Coverage",
      "Check the number of expected records and list each missing sample. Retain the station identifier and original observation time.",
      "",
      "## Comparing stations",
      "Only compare water-level values after checking the vertical datum, units and time zone.",
      "",
      "## Delivery",
      "Record the time window, source documents and any provisional readings in the final evidence table.",
    ].join("\n"),
  },
];

type LoadedDocument = {
  sourceId: string;
  version: string;
  text?: string;
  pdf?: PDFDocumentProxy;
};
const decoder = new TextDecoder();
const statusLabels: Record<ReviewStatus, string> = {
  pending: "Needs review",
  verified: "Verified",
  rejected: "Excluded",
};

function TextReader({
  text,
  focus,
  onQuote,
}: {
  text: string;
  focus?: EvidenceAnchor;
  onQuote: (anchor: EvidenceAnchor) => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const lines = useMemo(() => text.split(/\r?\n/), [text]);
  const linesPerPage = 180;
  const [start, setStart] = useState(0);
  useEffect(() => {
    if (focus?.line) setStart(Math.floor((focus.line - 1) / linesPerPage) * linesPerPage);
  }, [focus]);
  useEffect(() => {
    if (focus?.line)
      root.current
        ?.querySelector(`[data-line="${focus.line}"]`)
        ?.scrollIntoView({ block: "nearest" });
  }, [focus, start]);

  return (
    <>
      {lines.length > linesPerPage && (
        <div className="pdf-controls">
          <button
            className="domain-secondary"
            onClick={() => setStart(start - linesPerPage)}
            disabled={!start}
          >
            Previous lines
          </button>
          <span>
            {start + 1}–{Math.min(start + linesPerPage, lines.length)} / {lines.length}
          </span>
          <button
            className="domain-secondary"
            onClick={() => setStart(start + linesPerPage)}
            disabled={start + linesPerPage >= lines.length}
          >
            Next lines
          </button>
        </div>
      )}
      <div
        className="document-text"
        ref={root}
        tabIndex={0}
        aria-label="Document text"
        onMouseUp={() => {
          const selection = window.getSelection();
          if (
            !selection?.anchorNode ||
            !selection.focusNode ||
            !root.current?.contains(selection.anchorNode) ||
            !root.current.contains(selection.focusNode)
          )
            return;
          const line = (node: Node | null) =>
            Number(
              (node instanceof HTMLElement ? node : node?.parentElement)?.closest<HTMLElement>(
                "[data-line]",
              )?.dataset.line,
            );
          const start = Math.min(line(selection.anchorNode), line(selection.focusNode));
          const quote = selection.toString().trim();
          if (quote && start) onQuote({ line: start, quote: quote.slice(0, 1800) });
        }}
      >
        {lines.slice(start, start + linesPerPage).map((line, index) => {
          const number = start + index + 1;
          const heading = /^(#{1,6})\s+(.+)$/.exec(line);
          const text = heading ? heading[2] : line || " ";
          const match = focus?.line === number ? focus.match : undefined;
          const markAt = match
            ? ((!heading ? focus?.offset : undefined) ??
              text.toLowerCase().indexOf(match.toLowerCase()))
            : -1;
          return (
            <div
              className="document-line"
              data-line={number}
              data-focused={focus?.line === number}
              key={number}
            >
              <button
                className="document-line-number"
                title="Use this line as evidence"
                aria-label={`Select line ${number}`}
                disabled={!line.trim()}
                onClick={() => onQuote({ line: number, quote: line.slice(0, 1800) })}
              >
                {number}
              </button>
              <span className={heading ? `document-heading level-${heading[1].length}` : undefined}>
                {match && markAt >= 0 ? (
                  <>
                    {text.slice(0, markAt)}
                    <mark>{text.slice(markAt, markAt + match.length)}</mark>
                    {text.slice(markAt + match.length)}
                  </>
                ) : (
                  text
                )}
              </span>
            </div>
          );
        })}
      </div>
    </>
  );
}

export default function DocumentWorkbench({
  title,
  bridge,
  scope,
  demo,
  disabled,
}: {
  title: string;
  bridge: HostBridge;
  scope: string;
  demo: boolean;
  disabled: boolean;
}) {
  const sourcesKey = `codex-web:evidence-sources:${scope}`;
  const statusesKey = `codex-web:evidence-review:${scope}`;
  const [sources, setSources] = useState<DocumentSource[]>(() =>
    demo ? exampleSources : readSources(sourcesKey),
  );
  const [sourceId, setSourceId] = useState(() => sources[0]?.id || "");
  const [excluded, setExcluded] = useState<Set<string>>(() => new Set());
  const [loaded, setLoaded] = useState<LoadedDocument | null>(null);
  const [readerIssue, setReaderIssue] = useState("");
  const [notice, setNotice] = useState("");
  const [uploading, setUploading] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [page, setPage] = useState(1);
  const [zoom, setZoom] = useState(1);
  const [anchor, setAnchor] = useState<EvidenceAnchor>();
  const [focus, setFocus] = useState<EvidenceAnchor>();
  const [expectedVersion, setExpectedVersion] = useState("");
  const [query, setQuery] = useState("");
  const [matches, setMatches] = useState<EvidenceMatch[]>([]);
  const [statuses, setStatuses] = useState<Record<string, ReviewStatus>>(() =>
    demo ? {} : readReviewStatuses(statusesKey),
  );
  const [searching, setSearching] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const searchAbort = useRef<AbortController | null>(null);
  const dragDepth = useRef(0);
  const source = sources.find(({ id }) => id === sourceId);
  const fileUrl = useRef(bridge.documentUrl);
  fileUrl.current = bridge.documentUrl;
  const selectedSources = sources.filter(({ id }) => !excluded.has(id));
  const current = loaded?.sourceId === sourceId ? loaded : null;
  const validFocus = !expectedVersion || expectedVersion === current?.version;

  useEffect(() => () => searchAbort.current?.abort(), []);
  useEffect(() => {
    if (demo) return;
    try {
      localStorage.setItem(sourcesKey, JSON.stringify(sources.filter((item) => item.session)));
    } catch {
      // Session files stay available through the host's Files panel.
    }
  }, [demo, sources, sourcesKey]);
  useEffect(() => {
    if (demo) return;
    try {
      localStorage.setItem(
        statusesKey,
        JSON.stringify(
          Object.fromEntries(
            Object.entries(statuses)
              .filter(([, value]) => value !== "pending")
              .slice(-300),
          ),
        ),
      );
    } catch {
      // Decisions remain available while the review is open.
    }
  }, [demo, statuses, statusesKey]);

  useEffect(() => {
    setReaderIssue("");
    setLoaded(null);
    if (!source) return;
    const controller = new AbortController();
    let task: ReturnType<(typeof import("./pdf"))["loadPdf"]> | undefined;
    void (async () => {
      const bytes = await sourceBytes(source, fileUrl.current, controller.signal);
      const version = await documentVersion(bytes);
      if (controller.signal.aborted) return;
      if (source.format === "pdf") {
        const { loadPdf } = await import("./pdf");
        if (controller.signal.aborted) return;
        task = loadPdf(bytes);
        const pdf = await task.promise;
        if (!controller.signal.aborted) setLoaded({ sourceId: source.id, version, pdf });
      } else setLoaded({ sourceId: source.id, version, text: decoder.decode(bytes) });
    })().catch((error: unknown) => {
      if (!controller.signal.aborted)
        setReaderIssue(error instanceof Error ? error.message : "Unable to read this source.");
    });
    return () => {
      controller.abort();
      void task?.destroy().catch(() => {});
    };
  }, [source]);

  const openSource = (id: string, location?: EvidenceAnchor, version = "") => {
    setSourceId(id);
    setPage(location?.page || 1);
    setAnchor(location);
    setFocus(location);
    setExpectedVersion(version);
  };

  const addFiles = async (files: File[]) => {
    if (uploading || !files.length) return;
    const output: DocumentSource[] = [];
    const problems: string[] = [];
    const remaining = MAX_DOCUMENTS - sources.length;
    setUploading(true);
    setNotice("");
    try {
      for (const file of files.slice(0, remaining)) {
        const format = documentFormat(file.name);
        if (
          !format ||
          !file.size ||
          file.size > Math.min(bridge.documentLimit, DOCUMENT_SIZE_LIMIT)
        ) {
          problems.push(
            `${file.name}: use a non-empty PDF, Markdown or text file within the size limit.`,
          );
          continue;
        }
        try {
          const session = await bridge.importDocument?.(file);
          output.push({
            id: crypto.randomUUID(),
            name: file.name,
            format,
            ...(session ? { session } : { browserFile: file }),
          });
        } catch (error) {
          problems.push(
            `${file.name}: ${error instanceof Error ? error.message : "Could not import the file."}`,
          );
        }
      }
      if (output.length) {
        setSources((existing) => [...existing, ...output]);
        openSource(output[0].id);
      }
      if (files.length > remaining)
        problems.push(`A review can hold up to ${MAX_DOCUMENTS} sources.`);
      setNotice(problems.join(" "));
    } finally {
      setUploading(false);
      if (input.current) input.current.value = "";
    }
  };

  const runSearch = async () => {
    const term = query.trim();
    if (!term || searching || !selectedSources.length) return;
    searchAbort.current?.abort();
    const controller = new AbortController();
    searchAbort.current = controller;
    const output: EvidenceMatch[] = [];
    const problems: string[] = [];
    setSearching(true);
    setMatches([]);
    setNotice("");
    for (const entry of selectedSources) {
      if (controller.signal.aborted || output.length >= MAX_MATCHES) break;
      let task: ReturnType<(typeof import("./pdf"))["loadPdf"]> | undefined;
      try {
        const bytes = await sourceBytes(entry, fileUrl.current, controller.signal);
        const version = await documentVersion(bytes);
        const append = (evidence: EvidenceAnchor[]) => {
          for (const match of evidence)
            output.push({
              ...match,
              id: `${entry.id}:${version}:${match.page || match.line}:${match.offset}:${term.toLowerCase()}`,
              sourceId: entry.id,
              sourceName: entry.name,
              version,
            });
        };
        if (entry.format === "pdf") {
          const { loadPdf, pageText } = await import("./pdf");
          if (controller.signal.aborted) break;
          task = loadPdf(bytes);
          const pdf = await task.promise;
          let hasText = false;
          for (let index = 1; index <= Math.min(pdf.numPages, MAX_REVIEW_PAGES); index++) {
            if (controller.signal.aborted || output.length >= MAX_MATCHES) break;
            const text = await pageText(pdf, index);
            hasText ||= Boolean(text.trim());
            append(matchingAnchors(text, term, { page: index }, MAX_MATCHES - output.length));
          }
          if (!hasText)
            problems.push(`${entry.name} has no searchable text in the inspected pages.`);
          if (pdf.numPages > MAX_REVIEW_PAGES)
            problems.push(`${entry.name}: first ${MAX_REVIEW_PAGES} pages searched.`);
        } else {
          const lines = decoder.decode(bytes).split(/\r?\n/);
          for (const [index, line] of lines.entries()) {
            if (index % 2000 === 0) await new Promise((resolve) => window.setTimeout(resolve, 0));
            if (controller.signal.aborted || output.length >= MAX_MATCHES) break;
            append(matchingAnchors(line, term, { line: index + 1 }, MAX_MATCHES - output.length));
          }
        }
      } catch (error) {
        if (!controller.signal.aborted)
          problems.push(
            `${entry.name}: ${error instanceof Error ? error.message : "Unable to search."}`,
          );
      } finally {
        await task?.destroy().catch(() => {});
      }
    }
    if (searchAbort.current !== controller) return;
    setSearching(false);
    setMatches(output);
    if (controller.signal.aborted) problems.unshift("Search cancelled. Partial matches are shown.");
    else if (output.length === MAX_MATCHES)
      problems.unshift(`Showing the first ${MAX_MATCHES} matches.`);
    else if (!output.length) problems.unshift("No matching phrases in the selected sources.");
    setNotice(problems.join(" "));
  };

  const selectQuote = (quote: EvidenceAnchor) => {
    setAnchor(quote);
    setFocus(quote);
    setExpectedVersion("");
  };
  const saved = matches.filter(({ id }) => statuses[id] === "verified");
  const excludedMatches = matches.filter(({ id }) => statuses[id] === "rejected");
  const pendingMatches = matches.length - saved.length - excludedMatches.length;
  const hasExampleSources = sources.some((entry) => entry.example !== undefined);

  return (
    <section className="document-workbench">
      <header className="domain-heading">
        <div className="domain-heading-icon">
          <BookOpen />
        </div>
        <div>
          <h3>{title}</h3>
          <p>
            {sources.length} {sources.length === 1 ? "source" : "sources"} · {saved.length} verified
            {matches.length > 0 ? ` · ${matches.length} matches` : ""}
          </p>
        </div>
      </header>
      <div className="evidence-triage-strip" aria-label="Evidence review progress">
        <div className="evidence-triage-counts">
          <span>
            Sources <b>{sources.length}</b>
          </span>
          <span className="tone-verified">
            Verified <b>{saved.length}</b>
          </span>
          <span className="tone-pending">
            Pending <b>{pendingMatches}</b>
          </span>
          <span className="tone-rejected">
            Excluded <b>{excludedMatches.length}</b>
          </span>
        </div>
        {matches.length > 0 && (
          <div className="evidence-progress-bar" aria-hidden="true">
            <i
              className="seg-verified"
              style={{ width: `${(saved.length / matches.length) * 100}%` }}
            />
            <i
              className="seg-rejected"
              style={{ width: `${(excludedMatches.length / matches.length) * 100}%` }}
            />
          </div>
        )}
      </div>
      <div className="document-panels">
        <section className="domain-card evidence-sources">
          <div className="domain-panel-heading">
            <h3>Sources</h3>
            <small>{selectedSources.length} in search</small>
          </div>
          <div
            className="evidence-drop"
            data-dragging={dragOver}
            onDragEnter={(event) => {
              if (!event.dataTransfer.types.includes("Files")) return;
              event.preventDefault();
              dragDepth.current++;
              setDragOver(true);
            }}
            onDragOver={(event) => {
              if (event.dataTransfer.types.includes("Files")) event.preventDefault();
            }}
            onDragLeave={(event) => {
              event.preventDefault();
              dragDepth.current = Math.max(0, dragDepth.current - 1);
              if (!dragDepth.current) setDragOver(false);
            }}
            onDrop={(event) => {
              if (!event.dataTransfer.files.length) return;
              event.preventDefault();
              event.stopPropagation();
              dragDepth.current = 0;
              setDragOver(false);
              void addFiles(Array.from(event.dataTransfer.files));
            }}
          >
            <button
              className="domain-secondary"
              onClick={() => input.current?.click()}
              disabled={uploading || sources.length >= MAX_DOCUMENTS}
            >
              <Upload /> {uploading ? "Importing…" : "Add documents"}
            </button>
            <small>Drop PDF, Markdown or text here</small>
            <input
              type="file"
              hidden
              ref={input}
              accept=".pdf,.md,.markdown,.txt"
              multiple
              onChange={(event) => void addFiles(Array.from(event.target.files || []))}
            />
          </div>
          <ul className="evidence-source-list">
            {sources.map((item) => (
              <li key={item.id} data-selected={item.id === sourceId}>
                <input
                  type="checkbox"
                  checked={!excluded.has(item.id)}
                  aria-label={`Search ${item.name}`}
                  onChange={(event) => {
                    const checked = event.target.checked;
                    setExcluded((current) => {
                      const next = new Set(current);
                      if (checked) next.delete(item.id);
                      else next.add(item.id);
                      return next;
                    });
                  }}
                />
                <button className="domain-link" onClick={() => openSource(item.id)}>
                  <FileText />
                  <span>
                    <span className="evidence-source-title">
                      <b>{item.name}</b>
                      <em className={`evidence-format-pill fmt-${item.format}`}>
                        {item.format === "pdf" ? "PDF" : "MD"}
                      </em>
                    </span>
                    <small>
                      {item.example !== undefined
                        ? "Example"
                        : item.session
                          ? "Session file"
                          : "Browser file"}
                    </small>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </section>
        <section className="domain-card evidence-reader">
          <div className="domain-panel-heading">
            <div>
              <h3>{source?.name || "Reader"}</h3>
              {current?.pdf && <small>{current.pdf.numPages} pages</small>}
            </div>
            {!!current?.pdf && (
              <div className="pdf-controls">
                <button
                  className="domain-secondary"
                  onClick={() => openSource(sourceId, { page: page - 1, quote: "" })}
                  disabled={page <= 1}
                >
                  Previous
                </button>
                <span>
                  {page} / {current.pdf.numPages}
                </span>
                <button
                  className="domain-secondary"
                  onClick={() => openSource(sourceId, { page: page + 1, quote: "" })}
                  disabled={page >= current.pdf.numPages}
                >
                  Next
                </button>
                <select
                  aria-label="PDF zoom"
                  value={zoom}
                  onChange={(event) => setZoom(Number(event.target.value))}
                >
                  <option value={0.8}>80%</option>
                  <option value={1}>Fit width</option>
                  <option value={1.25}>125%</option>
                  <option value={1.5}>150%</option>
                </select>
              </div>
            )}
          </div>
          {!source ? (
            <p className="domain-empty">Add a document to open the reader.</p>
          ) : readerIssue ? (
            <p role="status" className="domain-empty">
              {readerIssue}
            </p>
          ) : !current ? (
            <p className="domain-empty" role="status">
              Opening source…
            </p>
          ) : current.pdf ? (
            <Suspense fallback={<p className="domain-empty">Loading PDF reader…</p>}>
              <PdfPage
                document={current.pdf}
                pageNumber={validFocus ? Math.min(page, current.pdf.numPages) : 1}
                zoom={zoom}
                focus={validFocus ? focus : undefined}
                onQuote={selectQuote}
              />
            </Suspense>
          ) : (
            <TextReader
              key={current.version}
              text={current.text || ""}
              focus={validFocus ? focus : undefined}
              onQuote={selectQuote}
            />
          )}
          {!validFocus && current && (
            <p className="domain-panel-note domain-warning">
              The source has changed since this excerpt was found. Search again to refresh the
              citation.
            </p>
          )}
          {anchor?.quote && validFocus && current && source && (
            <div className="evidence-quote">
              <div className="evidence-quote-meta">
                <strong>{anchor.page ? `Page ${anchor.page}` : `Line ${anchor.line}`}</strong>
                <span className="evidence-hash-pill" title={`SHA-256: ${current.version}`}>
                  <Fingerprint aria-hidden="true" />
                  {current.version.slice(0, 10)}
                </span>
              </div>
              <blockquote>{anchor.quote}</blockquote>
              <button
                className="domain-primary"
                disabled={disabled}
                onClick={() => bridge.insertDraft(documentPrompt(source, current.version, anchor))}
              >
                <MessageSquarePlus /> Use excerpt in draft
              </button>
            </div>
          )}
        </section>
      </div>
      <section className="domain-card evidence-results">
        <div className="domain-panel-heading">
          <div>
            <h3>Evidence review</h3>
            <small>Find an exact phrase across the selected sources</small>
          </div>
          <button
            className="domain-secondary"
            disabled={!saved.length}
            onClick={() =>
              downloadFile(
                "verified-evidence.md",
                [
                  "# Verified evidence",
                  ...saved.map(
                    (item) =>
                      `## ${item.sourceName} · ${item.page ? `page ${item.page}` : `line ${item.line}`}\n\nSHA-256: ${item.version}\n\n${item.quote
                        .split("\n")
                        .map((line) => `> ${line}`)
                        .join("\n")}`,
                  ),
                ].join("\n\n"),
                "text/markdown;charset=utf-8",
              )
            }
          >
            <Download /> Export verified
          </button>
        </div>
        <form
          className="evidence-search"
          onSubmit={(event) => {
            event.preventDefault();
            void runSearch();
          }}
        >
          <input
            type="search"
            aria-label="Evidence phrase"
            placeholder="e.g. coverage or vertical datum"
            maxLength={180}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          {searching ? (
            <button
              type="button"
              className="domain-secondary"
              onClick={() => searchAbort.current?.abort()}
            >
              Cancel
            </button>
          ) : (
            <button
              type="submit"
              className="domain-primary"
              disabled={!query.trim() || !selectedSources.length}
            >
              <Search /> Find evidence
            </button>
          )}
        </form>
        {!matches.length && !searching && hasExampleSources && (
          <div className="evidence-quick-terms" aria-label="Suggested phrases">
            <span>Quick search</span>
            {["coverage", "vertical datum", "missing"].map((term) => (
              <button key={term} type="button" onClick={() => setQuery(term)}>
                {term}
              </button>
            ))}
          </div>
        )}
        {notice && (
          <p role="status" className="domain-panel-note">
            {notice}
          </p>
        )}
        {matches.length > 0 && (
          <ul className="evidence-matches">
            {matches.map((match) => {
              const status = statuses[match.id] || "pending";
              const idx = match.match
                ? match.quote.toLowerCase().indexOf(match.match.toLowerCase())
                : -1;
              return (
                <li key={match.id} data-status={status}>
                  <div>
                    <div className="evidence-match-head">
                      <button
                        className="domain-link"
                        onClick={() => openSource(match.sourceId, match, match.version)}
                      >
                        {match.sourceName}
                      </button>
                      <span className="evidence-locator-pill">
                        {match.page ? `p. ${match.page}` : `L${match.line}`}
                      </span>
                    </div>
                    <p>
                      {match.match && idx >= 0 ? (
                        <>
                          {match.quote.slice(0, idx)}
                          <mark>{match.quote.slice(idx, idx + match.match.length)}</mark>
                          {match.quote.slice(idx + match.match.length)}
                        </>
                      ) : (
                        match.quote
                      )}
                    </p>
                  </div>
                  <div
                    className="evidence-status-pills"
                    role="group"
                    aria-label={`Review ${match.sourceName} ${match.page ? `page ${match.page}` : `line ${match.line}`}`}
                  >
                    {(
                      [
                        { key: "verified", label: statusLabels.verified, icon: Check },
                        { key: "pending", label: statusLabels.pending, icon: Clock3 },
                        { key: "rejected", label: statusLabels.rejected, icon: X },
                      ] as const
                    ).map(({ key, label, icon: Icon }) => (
                      <button
                        key={key}
                        type="button"
                        data-choice={key}
                        aria-pressed={status === key}
                        title={label}
                        aria-label={label}
                        onClick={() => setStatuses((current) => ({ ...current, [match.id]: key }))}
                      >
                        <Icon aria-hidden="true" />
                      </button>
                    ))}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </section>
  );
}
