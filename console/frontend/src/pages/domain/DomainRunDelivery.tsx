import { useEffect, useRef, useState } from "react";
import { Copyable } from "../../components/primitives/Feedback";
import { ApiError } from "../../core/http";
import { useI18n } from "../../core/preferences";
import { useDomainText, type DomainCopyKey } from "./copy";
import { apiRunPath, formatNumber, type FrozenOutcome, type RunPluginBundle } from "./model";

const stoppingReasons: Record<NonNullable<FrozenOutcome["stop_basis"]>, DomainCopyKey> = {
  target_met: "stopTargetMet",
  scope_complete: "stopScopeComplete",
  no_supported_plan: "stopNoSupportedPlan",
  statistical_limit: "stopStatisticalLimit",
};

export function FrozenOutcomeCard({ outcome, cliVersion }: { outcome: FrozenOutcome; cliVersion?: string | null }) {
  const { language, tx } = useDomainText();
  const { t } = useI18n();
  const { base_harness: base, plugin_changes: changes, target, target_met, stop_basis: reason } = outcome;
  const groups: [DomainCopyKey, string[]][] = changes ? [
    ["addedPlugins", changes.added],
    ["modifiedPlugins", changes.modified.map(change => change.from + " → " + change.to)],
    ["removedPlugins", changes.removed],
  ] : [];
  if (!reason && typeof target !== "number" && !base && !changes) return null;

  return <section aria-labelledby="domain-result-heading" className="grid min-w-0 gap-3">
    <h3 id="domain-result-heading" className="font-semibold">{tx("frozenOutcome")}</h3>
    {changes && <div className="grid gap-2 text-sm">
      <h4 className="font-medium">{tx("pluginChanges")}</h4>
      {groups.some(([, refs]) => refs.length) ? <dl className="grid gap-2">
        {groups.filter(([, refs]) => refs.length).map(([label, refs]) => <div key={label}>
          <dt className="text-xs text-muted">{tx(label)} ({formatNumber(refs.length, language)})</dt>
          <dd><ul className="mt-0.5 grid gap-1 font-mono text-xs [overflow-wrap:anywhere]">
            {refs.map(ref => <li key={ref}>{ref}</li>)}
          </ul></dd>
        </div>)}
      </dl> : <p className="text-sm text-muted">{tx("noPluginChanges")}</p>}
    </div>}
    <dl className="domain-delivery-details grid gap-3 text-sm">
      {reason && <div>
        <dt className="text-xs text-muted">{tx("frozenStopBasis")}</dt>
        <dd>{tx(stoppingReasons[reason])}</dd>
      </div>}
      {target === null && <div>
        <dt className="text-xs text-muted">{tx("frozenTarget")}</dt>
        <dd>{t("Not set", "未设置")}</dd>
      </div>}
      {typeof target === "number" && <div>
        <dt className="text-xs text-muted">{tx("frozenTarget")}</dt>
        <dd className="flex flex-wrap items-baseline gap-2">
          <span className="font-semibold tabular-nums">{formatNumber(target, language, true)}</span>
          {typeof target_met === "boolean" && <span className={target_met ? "text-xs text-ok" : "text-xs text-muted"}>
            {tx(target_met ? "frozenTargetMet" : "frozenTargetMissed")}
          </span>}
        </dd>
      </div>}
      {base && <div>
        <dt className="text-xs text-muted">{tx("frozenBase")}</dt>
        <dd className="break-words">
          {base.name === "codex" ? <>
            Codex{cliVersion && " " + cliVersion}
            {base.version && <span className="ms-1">({tx("adapter")} {base.version})</span>}
          </> : base.name + (base.version ? " " + base.version : "")}
          {base.sha256 && <span className="ms-2 font-mono">
            <Copyable label={tx("frozenBase")} value={base.sha256}>{base.sha256.slice(0, 12)}</Copyable>
          </span>}
        </dd>
        <dd className="text-xs text-muted">{tx("frozenBaseHint")}</dd>
      </div>}
    </dl>
  </section>;
}

const bundleFailureLabels: Record<NonNullable<RunPluginBundle["reason"]>, DomainCopyKey> = {
  archive_invalid: "invalidPluginPackage",
  manifest_invalid: "invalidPluginManifest",
  pin_unavailable: "missingPluginPin",
  pin_invalid: "invalidPluginPin",
  storage_unavailable: "pluginDeliveryStorage",
};

export function PluginBundle({ bundle, runId, busy, disabled, onRetry, onRefresh }: {
  bundle: RunPluginBundle;
  runId: string;
  busy: boolean;
  disabled: boolean;
  onRetry?: () => void;
  onRefresh: () => void;
}) {
  const { tx } = useDomainText();
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState(false);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const ready = bundle.status === "ready";
  const libraryPending = bundle.library_status === "pending";
  const canRetry = !ready || libraryPending;
  const downloadPath = `${apiRunPath(runId)}/plugin-bundle`;
  const unavailable = bundle.reason ? tx(bundleFailureLabels[bundle.reason]).replace("{ref}", bundle.ref ?? "")
    : bundle.ref ? tx("missingPluginPackage").replace("{ref}", bundle.ref) : null;

  async function download() {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setDownloading(true);
    setDownloadError(false);
    try {
      const response = await fetch(downloadPath, { signal: controller.signal });
      if (!response.ok) throw new ApiError(response.status, null);
      const blob = await response.blob();
      if (controller.signal.aborted) return;
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `harnessgrad-plugins-${runId}.zip`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
    } catch {
      if (!controller.signal.aborted) {
        setDownloadError(true);
        onRefresh();
      }
    } finally {
      if (!controller.signal.aborted) setDownloading(false);
      request.current = null;
    }
  }

  return <section aria-labelledby="domain-plugin-bundle-heading" aria-busy={busy || downloading}
    className="domain-delivery-bundle" data-ready={ready}>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 id="domain-plugin-bundle-heading" className="font-semibold">{tx("pluginBundle")}</h3>
      <span className={ready ? "badge badge--ok" : "badge badge--warn"} role="status">
        {tx(ready ? "bundleReady" : "bundleUnavailable")}
      </span>
    </div>
    {!ready && unavailable && <p className="break-words text-sm text-muted">{unavailable}</p>}
    {ready && downloadError && <p role="alert" className="error break-words text-sm">{tx("pluginDownloadFailed")}</p>}
    {libraryPending && <p className="text-sm text-muted">{tx("pluginLibraryUpdatePending")}</p>}
    <div className="flex flex-wrap items-center gap-2">
      {ready && <a className="btn btn--primary" href={downloadPath} download aria-disabled={downloading || undefined}
        onClick={event => { event.preventDefault(); void download(); }}>
        {tx(downloading ? "downloadingPluginBundle" : "downloadPluginBundle")}</a>}
      {canRetry && onRetry && <button type="button" className="btn" disabled={disabled || downloading}
        onClick={() => { setDownloadError(false); onRetry(); }}>
        {tx(busy ? "retryingPluginBundle" : ready ? "retryLibraryUpdate" : "retryPluginBundle")}
      </button>}
    </div>
  </section>;
}
