import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Copyable, Tooltip } from "../../components/primitives/Feedback";
import PageHeader from "../../components/primitives/PageHeader";
import { useI18n } from "../../core/preferences";
import { useDomainText } from "./copy";
import DomainRenameIcon from "./DomainRenameIcon";
import { dateOf, relativeDate, type RunDetail } from "./model";
import "./domain-run-header.css";

const titleFormId = "domain-run-title-form";

function RunDate({ date, created, updated }: { date: Date; created: Date | null; updated: Date | null }) {
  const { language, tx } = useDomainText();
  const calendar = useMemo(() => new Intl.DateTimeFormat(language, { dateStyle: "medium", timeStyle: "medium" }), [language]);
  const relative = useMemo(() => new Intl.RelativeTimeFormat(language, { numeric: "auto" }), [language]);
  const [now, setNow] = useState(Date.now);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 10_000);
    return () => window.clearInterval(timer);
  }, []);

  return <Tooltip description={<>
    {created && <span className="block">{tx("createdAt").replace("{date}", calendar.format(created))}</span>}
    {updated && <span className="block">{tx("updatedAt").replace("{date}", calendar.format(updated))}</span>}
  </>}>
    <time id="domain-run-dates" className="whitespace-nowrap" dateTime={date.toISOString()} tabIndex={0}>
      {tx(updated ? "updatedAt" : "createdAt").replace("{date}", relativeDate(date, now, relative))}
    </time>
  </Tooltip>;
}

export default function DomainRunHeader({ runId, detail, actions, onRefresh, refreshDisabled, onRename }: {
  runId: string;
  detail: RunDetail | null;
  actions: ReactNode;
  onRefresh: () => void;
  refreshDisabled: boolean;
  onRename: (title: string) => Promise<boolean>;
}) {
  const { tx } = useDomainText();
  const { t } = useI18n();
  const nameInput = useRef<HTMLInputElement>(null);
  const renameButton = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const editing = draft !== null;
  const title = detail?.title || (detail ? t("Untitled run", "未命名运行") : t("Run", "运行"));
  const editLabel = t("Rename run", "重命名运行");
  const id = detail?.id ?? runId;
  const harnessName = detail?.base_harness_name === "codex" ? "Codex" : detail?.base_harness_name;
  const created = dateOf(detail?.created_at);
  const updated = dateOf(detail?.updated_at);
  const date = updated ?? created;

  useLayoutEffect(() => {
    if (editing) {
      nameInput.current?.focus();
      nameInput.current?.select();
    } else if (restoreFocus.current) {
      renameButton.current?.focus();
      restoreFocus.current = false;
    }
  }, [editing]);

  function finishEditing() {
    restoreFocus.current = true;
    setDraft(null);
    setError("");
  }

  async function saveName(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = draft?.trim();
    if (saving || !name) return;
    if (Array.from(name).length > 80) {
      setError(t("Use 80 characters or fewer.", "名称最多 80 个字符。"));
      nameInput.current?.focus();
      return;
    }
    if (name === detail?.title) {
      finishEditing();
      return;
    }
    setSaving(true);
    setError("");
    const saved = await onRename(name).catch(() => false);
    setSaving(false);
    if (saved) finishEditing();
    else {
      setError(t("Could not save the run name.", "未能保存运行名称。"));
      nameInput.current?.focus();
    }
  }

  return <PageHeader className="domain-run-header"
    title={<>
      <a className="text-muted" href="/domain.html">{t("Customization", "领域定制")}</a>
      <span className="mx-1.5 text-muted">{" / "}</span>
      {draft === null
        ? <span id="domain-overview">{title}</span>
        : <input id="domain-run-title" className="input max-w-full align-middle text-base" size={26}
          aria-label={t("Run name", "运行名称")} aria-invalid={Boolean(error)}
          aria-describedby={error ? "domain-run-title-error" : undefined}
          ref={nameInput} form={titleFormId} value={draft} readOnly={saving}
          onChange={event => { setDraft(event.currentTarget.value); setError(""); }}
          onKeyDown={event => {
            if (event.key === "Escape" && !event.nativeEvent.isComposing && !saving) {
              event.preventDefault();
              finishEditing();
            }
          }} />}
    </>}
    badge={editing
      ? <form id={titleFormId} className="flex items-center gap-1" onSubmit={event => void saveName(event)}>
          <button className="btn btn--sm btn--accent" type="submit" disabled={saving || !draft?.trim()}>
            {t("Save", "保存")}
          </button>
          <button className="btn btn--sm btn--ghost" type="button" disabled={saving} onClick={finishEditing}>
            {t("Cancel", "取消")}
          </button>
        </form>
      : detail && <Tooltip description={editLabel}>
          <button className="btn btn--sm btn--ghost size-7 p-0 text-muted" type="button" aria-label={editLabel}
            ref={renameButton} onClick={() => setDraft(detail.title ?? "")}>
            <DomainRenameIcon />
          </button>
        </Tooltip>}
    subtitle={<>
      {error && <p id="domain-run-title-error" className="mb-1 text-xs text-bad" role="alert">{error}</p>}
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 text-xs">
        {harnessName && <span id="domain-base-harness" className="flex flex-wrap gap-x-1 [overflow-wrap:anywhere]">
          <span className="font-medium">{harnessName}{detail?.base_harness_cli_version && ` ${detail.base_harness_cli_version}`}</span>
          {detail?.base_harness_adapter_version && <span>({tx("adapter")} {detail.base_harness_adapter_version})</span>}
        </span>}
        {date && <RunDate date={date} created={created} updated={updated} />}
        <span id="domain-run-id" className="whitespace-nowrap font-mono" title={id}>
          <Copyable value={id} label={tx("copyRunId")}>{id.length > 10 ? `${id.slice(0, 10)}…` : id}</Copyable>
        </span>
      </div>
    </>}
    actions={<>
      <Tooltip description={tx("refresh")} align="end">
        <button id="domain-refresh" className="btn btn--ghost size-9 p-0" type="button"
          aria-label={tx("refresh")} disabled={refreshDisabled} onClick={onRefresh}>
          <svg aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 24 24"
            fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <path d="M3 12a9 9 0 0 1 15.4-6.4L21 8m0-5v5h-5M21 12a9 9 0 0 1-15.4 6.4L3 16m0 5v-5h5" />
          </svg>
        </button>
      </Tooltip>
      {actions}
    </>} />;
}
