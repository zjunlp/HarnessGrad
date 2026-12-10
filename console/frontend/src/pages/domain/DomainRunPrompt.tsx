import { useMemo, useState } from "react";
import { Copyable, Skeleton } from "../../components/primitives/Feedback";
import { ApiError, asRecord } from "../../core/http";
import { useI18n } from "../../core/preferences";
import { useResource } from "../../core/resources";
import { closeOnBackdrop, useDialog } from "../../shell/useDialog";
import { useDomainText } from "./copy";
import { apiRunPath } from "./model";

export default function DomainRunPrompt({ runId }: { runId: string }) {
  const { tx } = useDomainText();
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const dialog = useDialog(open);
  const { data, loading, refreshing, error, refresh } = useResource<{ prompt: string }>(apiRunPath(runId) + "/prompt");
  const prompt = typeof data?.prompt === "string" ? data.prompt : null;
  const preview = useMemo(() => prompt?.trim().split(/\r?\n(?:[\t ]*\r?\n)*/, 3).join("\n"), [prompt]);
  const missing = error instanceof ApiError && asRecord(error.payload)?.error === "domain-prompt-unavailable";
  const unavailable = tx(missing ? "originalInputMissing" : "originalInputFailed");

  function close() {
    setOpen(false);
  }

  return <>
    <section className="card domain-run-panel" aria-labelledby="domain-task-input-heading">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id="domain-task-input-heading" className="text-sm font-semibold">{t("Task input", "任务输入")}</h3>
        <button type="button" className="btn btn--sm btn--ghost shrink-0" aria-haspopup="dialog"
          aria-label={tx("viewOriginalInput")} aria-expanded={open} aria-controls="domain-prompt" onClick={() => setOpen(true)}>
          {t("View full text", "查看全文")}
        </button>
      </div>
      <div id="domain-task-input-preview" className="mt-2 min-h-[3lh] text-sm leading-relaxed" aria-busy={loading || refreshing}>
        {preview ? <p className="line-clamp-3 whitespace-pre-line text-muted [overflow-wrap:anywhere]">{preview}</p>
          : loading ? <Skeleton label={tx("loading")} />
            : <p className="text-muted">{unavailable}</p>}
      </div>
    </section>
    <dialog ref={dialog} id="domain-prompt" className="dialog flex-col overflow-hidden p-0 open:flex"
      aria-labelledby="domain-prompt-title" onClick={event => closeOnBackdrop(event, close)} onCancel={event => {
        event.preventDefault();
        close();
      }}>
      <header className="flex shrink-0 items-center gap-2 border-b border-line px-5 py-3">
        <h2 id="domain-prompt-title" className="me-auto text-lg font-semibold">{tx("originalInput")}</h2>
        {prompt !== null && <Copyable value={prompt} label={tx("copyOriginalInput")} children="" />}
        <button type="button" className="btn btn--ghost size-8 min-h-0 shrink-0 p-0 text-lg"
          ref={button => { if (button) button.autofocus = true; }}
          aria-label={tx("closeOriginalInput")} onClick={close}>×</button>
      </header>
      <div className="min-h-0 overflow-auto overscroll-contain p-5">
        {prompt !== null
          ? <pre id="domain-prompt-text" className="whitespace-pre-wrap font-sans text-sm leading-relaxed [overflow-wrap:anywhere]"
              tabIndex={0}>{prompt}</pre>
          : loading ? <Skeleton label={tx("loading")} />
            : <div className="flex flex-wrap items-center gap-2">
              <p role="status" className="text-sm text-muted">{unavailable}</p>
              <button className="btn btn--sm" type="button" onClick={refresh}>{tx("retryOriginalInput")}</button>
            </div>}
      </div>
    </dialog>
  </>;
}
