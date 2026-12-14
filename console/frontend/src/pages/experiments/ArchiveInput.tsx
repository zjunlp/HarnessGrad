import { useRef, useState } from "react";
import { useI18n } from "../../core/preferences";

export function ArchiveRequirements() {
  const { t } = useI18n();
  return <aside className="grid min-w-0 gap-3 rounded-lg bg-inset p-4" aria-labelledby="submit-boundary-title">
    <h2 id="submit-boundary-title" className="font-medium">{t("Archive requirements", "归档要求")}</h2>
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-2 text-sm">
      <dt className="text-muted">{t("Extracted", "解包上限")}</dt><dd>200 MiB</dd>
      <dt className="text-muted">{t("Manifest", "清单文件")}</dt>
      <dd><code>harness.json</code>{t(" at the archive root or in its only top-level folder.", " 放在归档根目录或唯一的顶层文件夹中。")}</dd>
      <dt className="text-muted">{t("Entrypoint", "入口")}</dt>
      <dd className="break-words"><code>entrypoint --task task.json --workdir dir</code></dd>
    </dl>
  </aside>;
}

export default function ArchiveInput({ chooseFile, disabled, error, selected }: {
  chooseFile: (file?: File) => void; disabled: boolean; error?: string | null; selected?: string;
}) {
  const { t } = useI18n();
  const fileInput = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  return <>
    <input id="archive" ref={fileInput} type="file" accept=".tar,.gz,.tgz,.zip,application/gzip,application/x-tar,application/zip"
      hidden onChange={(event) => { chooseFile(event.currentTarget.files?.[0]); event.currentTarget.value = ""; }} />
    {selected ? <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-inset px-4 py-3">
      <div id="selected-import" role="status" className="grid min-w-0 gap-1 text-sm">
        <span className="text-xs text-muted">{t("Selected Harness", "已选中的 Harness")}</span>
        <strong className="break-all font-medium">{selected}</strong>
      </div>
      <button id="reimport" type="button" className="btn btn--sm" disabled={disabled}
        aria-describedby={error ? "submit-file-error" : undefined} onClick={() => fileInput.current?.click()}>
        {t("Re-import", "重新导入")}
      </button>
    </div> : <button id="dropzone" type="button" aria-describedby={error ? "upload-help submit-file-error" : "upload-help"}
      aria-invalid={Boolean(error) || undefined} disabled={disabled}
      className={`grid gap-1 rounded-lg border border-dashed px-5 py-6 text-center hover:border-accent hover:bg-accent-soft ${dragging ? "border-accent bg-accent-soft" : "border-line bg-inset"}`}
      onClick={() => fileInput.current?.click()}
      onDragOver={(event) => { event.preventDefault(); if (!disabled) setDragging(true); }}
      onDragLeave={() => setDragging(false)}
      onDrop={(event) => {
        event.preventDefault();
        setDragging(false);
        if (!disabled) chooseFile(event.dataTransfer.files[0]);
      }}>
      <strong className="font-semibold">{t("Choose or drop a Harness archive", "选择或拖入 Harness 归档")}</strong>
      <span id="upload-help" className="flex flex-wrap items-baseline justify-center gap-x-2 text-sm text-muted">
        <span>tar.gz / tar / zip</span>
        <span className="text-xs">{t("Up to 20 MiB", "最大 20 MiB")}</span>
      </span>
    </button>}
  </>;
}
