import { useState, type FormEvent } from "react";
import Select from "../../components/primitives/Select";
import { nativeWebSearchStatus } from "../../core/modelCapabilities";
import { useI18n } from "../../core/preferences";
import { closeOnBackdrop, useDialog } from "../../shell/useDialog";
import { useDomainText, type DomainCopyKey } from "./copy";
import { formatNumber, type RunDetail, type RunReference } from "./model";

type ReferenceKind = "path" | "url" | "text";
export type ReferenceReplacement = Partial<Record<ReferenceKind, string>>;
type RetryReference = (id: string, replacement?: ReferenceReplacement) => Promise<boolean>;

const referenceLabels: Record<RunReference["status"], DomainCopyKey> = {
  pending: "referencePending", loaded: "referenceLoaded", failed: "referenceFailed",
};
const referenceColors: Record<RunReference["status"], string> = {
  pending: "text-muted", loaded: "text-ok", failed: "text-bad",
};
const referenceReasons: Record<NonNullable<RunReference["reason"]>, DomainCopyKey> = {
  unavailable_local: "referenceLocalUnavailable", unavailable_web: "referenceWebUnavailable",
  invalid_text: "referenceTextInvalid",
};

function ReferenceStatuses({ references, disabled, onRetry }: {
  references: RunReference[];
  disabled: boolean;
  onRetry: RetryReference;
}) {
  const { tx } = useDomainText();
  const [editing, setEditing] = useState<string | null>(null);
  const [kind, setKind] = useState<ReferenceKind>("text");
  const [value, setValue] = useState("");
  const kinds = [
    { value: "text", label: tx("replacementText") },
    { value: "path", label: tx("replacementPath") },
    { value: "url", label: tx("replacementUrl") },
  ] as const;

  async function submit(event: FormEvent<HTMLFormElement>, id: string) {
    event.preventDefault();
    const replacement = value.trim();
    if (disabled || !replacement) return;
    if (await onRetry(id, { [kind]: replacement })) setEditing(null);
  }

  return <ul id="domain-references" role="list" aria-label={tx("referenceStatus")} className="grid gap-2 text-sm">
    {references.map(({ id, label: sourceLabel, status, reason, retryable, replaceable }) => {
      const number = /^source-(\d+)$/.exec(id)?.[1];
      const label = sourceLabel || (id === "task-brief" ? tx("goal") : id === "reference-text" || /^source-[a-f0-9]{32}$/.test(id) ? tx("pastedReference")
        : number ? tx("referenceNumber").replace("{number}", number) : id);
      const statusLabel = (reason && referenceReasons[reason]) || referenceLabels[status];
      return <li key={id} className="grid min-w-0 gap-2">
        <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_fit-content(50%)] items-baseline gap-x-2">
          <span className="flex min-w-0 items-baseline gap-2">
            <span aria-hidden="true" className={"size-1.5 shrink-0 rounded-full bg-current " + referenceColors[status]} />
            <span className="text-ink [overflow-wrap:anywhere]">{label}</span>
          </span>
          <span className={"text-end text-xs " + (status === "failed" ? "text-bad" : "text-muted")}>{tx(statusLabel)}</span>
        </div>
        {retryable && <div className="flex flex-wrap gap-2">
          <button className="btn btn--sm" type="button" disabled={disabled} onClick={() => void onRetry(id)}>
            {tx("retryReference")}
          </button>
          {replaceable && editing !== id && <button className="btn btn--sm" type="button" disabled={disabled}
            onClick={() => { setEditing(id); setKind("text"); setValue(""); }}>
            {tx("replaceReference")}
          </button>}
        </div>}
        {editing === id && replaceable && <form className="grid gap-2 rounded-md bg-inset p-3"
          onSubmit={event => void submit(event, id)}>
          <Select aria-label={tx("replacementKind")} options={kinds} value={kind} disabled={disabled}
            onValueChange={next => {
              if (next === "path" || next === "url" || next === "text") setKind(next);
            }} />
          <label className="grid gap-1">
            <span>{tx(kind === "path" ? "replacementPath" : kind === "url" ? "replacementUrl" : "replacementText")}</span>
            <textarea className="textarea" rows={kind === "text" ? 3 : 1} value={value} disabled={disabled}
              onChange={event => setValue(event.currentTarget.value)} required />
          </label>
          <div className="flex flex-wrap gap-2">
            <button className="btn btn--primary btn--sm" disabled={disabled || !value.trim()} type="submit">{tx("replaceAndRetry")}</button>
            <button className="btn btn--sm" type="button" onClick={() => setEditing(null)}>{tx("cancelReplacement")}</button>
          </div>
        </form>}
      </li>;
    })}
  </ul>;
}

function AddReference({ disabled, onAdd }: { disabled: boolean; onAdd: (source: ReferenceReplacement) => Promise<boolean> }) {
  const { tx } = useDomainText();
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<ReferenceKind>("text");
  const [value, setValue] = useState("");
  const [failed, setFailed] = useState(false);
  const dialog = useDialog(open);
  const kinds = [
    { value: "text", label: tx("replacementText") },
    { value: "path", label: tx("replacementPath") },
    { value: "url", label: tx("replacementUrl") },
  ] as const;
  const title = t("Add reference", "补充参考资料");
  const field = kind === "path" ? "replacementPath" : kind === "url" ? "replacementUrl" : "replacementText";

  function close() {
    setOpen(false);
    setFailed(false);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const source = value.trim();
    if (disabled || !source) return;
    setFailed(false);
    if (await onAdd({ [kind]: source })) {
      setValue("");
      close();
    } else {
      setFailed(true);
    }
  }

  return <>
    <button type="button" className="btn btn--sm btn--ghost shrink-0" disabled={disabled}
      aria-haspopup="dialog" aria-controls="domain-add-reference" onClick={() => setOpen(true)}>{title}</button>
    <dialog ref={dialog} id="domain-add-reference" className="dialog max-w-md" aria-labelledby="domain-add-reference-title"
      onClick={event => closeOnBackdrop(event, close)} onCancel={event => { event.preventDefault(); close(); }}>
      <form className="grid min-w-0 gap-3" onSubmit={event => void submit(event)}>
        <h2 id="domain-add-reference-title" className="text-base font-semibold">{title}</h2>
        <Select aria-label={t("Reference type", "资料类型")} options={kinds} value={kind} disabled={disabled} onValueChange={next => {
          if (next === "text" || next === "path" || next === "url") { setKind(next); setFailed(false); }
        }} />
        <label className="grid gap-1 text-sm">
          <span>{tx(field)}</span>
          <textarea className="textarea" rows={kind === "text" ? 4 : 1} value={value} disabled={disabled} required
            onChange={event => { setValue(event.currentTarget.value); setFailed(false); }} />
        </label>
        {failed && <p className="text-sm text-bad" role="alert">
          {t("Could not add the reference. Check the input or wait for the current job to finish.", "无法补充这份资料。请检查填写内容，或等当前作业结束。")}
        </p>}
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" className="btn" onClick={close}>{tx("cancelReplacement")}</button>
          <button type="submit" className="btn btn--primary" disabled={disabled || !value.trim()}>{t("Add", "添加")}</button>
        </div>
      </form>
    </dialog>
  </>;
}

export default function DomainRunReferences({ detail, disabled, onRetry, onAdd }: {
  detail: RunDetail | null;
  disabled: boolean;
  onRetry: RetryReference;
  onAdd: (source: ReferenceReplacement) => Promise<boolean>;
}) {
  const { language, tx } = useDomainText();
  const { t } = useI18n();
  const fields = [
    ["source_count", "sourceCount"], ["import_count", "importCount"], ["trials", "trials"],
  ] as const;
  const rows: { label: DomainCopyKey; value: string }[] = fields.flatMap(([field, label]) => {
    const count = detail?.summary?.[field];
    return Number.isFinite(count) ? [{ label, value: formatNumber(count, language) }] : [];
  });
  const published = (detail?.data_counts?.train ?? 0) + (detail?.data_counts?.validation ?? 0);
  if (!detail?.data_plan && !published && Number.isFinite(detail?.summary?.questions)) {
    rows.push({ label: "questionCount", value: formatNumber(detail?.summary?.questions, language) });
  }

  const references = detail?.references ?? [];
  const canAdd = detail?.can_add_reference === true;
  const search = nativeWebSearchStatus(detail?.native_web_search, language);
  const hasConfiguration = rows.length > 0 || Boolean(search);
  return <div id="domain-summary" className="card domain-run-panel"
    hidden={!hasConfiguration && !references.length && !canAdd}>
    <section className="grid gap-2" aria-labelledby="domain-run-config-heading" hidden={!hasConfiguration}>
      <h3 id="domain-run-config-heading" className="text-sm font-semibold">
        {t("Configuration and capabilities", "运行配置与能力")}
      </h3>
      <dl id="domain-summary-metrics" hidden={!rows.length} className="text-xs tabular-nums">
        {rows.map(({ label, value }) => <div key={label} className="flex items-baseline justify-between gap-2 py-1">
          <dt className="text-muted">{tx(label)}</dt>
          <dd className="font-mono font-medium">{value}</dd>
        </div>)}
      </dl>
      {search && <p id="domain-run-native-search" className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 text-xs">
        <span className="text-muted">{search.label}</span>
        <span className={"inline-flex items-center gap-1.5 " + (search.matched ? "font-medium text-ok" : "text-muted")}>
          <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-current" />
          {search.status}
        </span>
      </p>}
    </section>
    {(references.length > 0 || canAdd) && <section aria-labelledby="domain-reference-heading"
      className={"grid gap-2" + (hasConfiguration ? " border-t border-line pt-3" : "")}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id="domain-reference-heading" className="text-sm font-semibold">{t("References", "参考资料")}</h3>
        {canAdd && <AddReference disabled={disabled} onAdd={onAdd} />}
      </div>
      {references.length > 0 && <ReferenceStatuses references={references} disabled={disabled} onRetry={onRetry} />}
    </section>}
  </div>;
}
