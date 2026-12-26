import { Download } from "lucide-react";
import {
  memo,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { projectLabel as label } from "../delivery";
import { canRecheck, verifying, type createTurnFiles } from "../turn-files";

function archiveError(status: number) {
  if (status === 409)
    return label(
      "A snapshot could not be verified. Check the links and retry.",
      "快照未通过复核，请检查文件状态后重试。",
    );
  if (status === 422)
    return label(
      "File names may conflict or be invalid when extracted. Download individually.",
      "解压时文件名可能冲突或无效，请逐个下载。",
    );
  if (status === 413)
    return label(
      "The files exceed ZIP32 limits or the file list is too large for one request. Download individually.",
      "文件超出 ZIP32 格式限制，或文件清单超过消息容量。请逐个下载。",
    );
  if (status === 429)
    return label(
      "Another ZIP is in progress. Try again shortly.",
      "其他文件正在打包，请稍后重试。",
    );
  return label(
    "Download failed. Retry or use the individual file links.",
    "下载失败，请重试或使用文件旁的下载链接。",
  );
}

type Props = {
  turnFiles: ReturnType<typeof createTurnFiles>;
  turnId: string;
  paths: Set<string>;
  partial: boolean;
};

export const TurnFileArchive = memo(
  function TurnFileArchive({ turnFiles, turnId, paths, partial }: Props) {
    const archive = useMemo(() => turnFiles.archive(turnId, paths), [turnFiles, turnId, paths]);
    const states = useSyncExternalStore(archive.subscribe, archive.snapshot, archive.snapshot);
    const saved = states.filter((state) => state.status === "saved").length;
    const pending = states.filter(verifying).length;
    const retryable = states.filter(canRecheck).length;
    const omitted = states.length - saved - pending;
    const [selection, setSelection] = useState<Map<string, string> | null>(null);
    const choices = selection ? archive.available(states) : [];
    const versions = new Map(choices.map(({ path, state }) => [path, state.sha256]));
    const stale = new Set<string>();
    for (const [path, sha256] of selection ?? [])
      if (versions.get(path) !== sha256) stale.add(path);
    const panel = useRef<HTMLDivElement>(null);
    const panelId = useId();
    const open = selection !== null;
    useLayoutEffect(() => {
      if (open) panel.current?.scrollIntoView({ block: "nearest" });
    }, [open, stale.size]);
    useLayoutEffect(() => setSelection(null), [turnFiles, turnId]);
    const active = useRef<AbortController | null>(null);
    const [busy, setBusy] = useState<"all" | "selected" | null>(null);
    const [error, setError] = useState("");
    const alert = useRef<HTMLSpanElement>(null);
    useEffect(() => {
      if (error) alert.current?.scrollIntoView({ block: "nearest" });
    }, [error]);
    // Loading another history page can extend the same turn while a ZIP is in flight.
    useLayoutEffect(() => {
      setBusy(null);
      setError("");
      return () => {
        active.current?.abort();
        active.current = null;
      };
    }, [archive]);

    function choose(next: Map<string, string> | null) {
      setSelection(next);
      setError("");
    }

    function toggle(path: string, sha256: string) {
      const next = new Map(selection);
      if (!next.delete(path)) next.set(path, sha256);
      choose(next);
    }

    async function download(selected?: ReadonlyMap<string, string>) {
      if (active.current) return;
      const request = new AbortController();
      const cancel = () => request.abort();
      window.addEventListener("pagehide", cancel);
      active.current = request;
      setBusy(selected ? "selected" : "all");
      setError("");
      try {
        const result = await archive.download(states, request.signal, selected);
        if (request.signal.aborted) return;
        if (typeof result === "number") return setError(archiveError(result));
        // Let Content-Disposition start a native download. If the ticket has
        // expired, the error page opens separately from the conversation.
        const link = document.createElement("a");
        link.href = result;
        if (link.origin !== window.location.origin) return setError(archiveError(0));
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.click();
      } catch {
        if (!request.signal.aborted) setError(archiveError(0));
      } finally {
        window.removeEventListener("pagehide", cancel);
        if (active.current === request) {
          active.current = null;
          setBusy(null);
        }
      }
    }

    return (
      <div className="turn-file-archive">
        {saved >= 2 && (
          <button
            type="button"
            className="turn-file-archive-download"
            onClick={() => void download()}
            disabled={!!busy || pending > 0}
          >
            <Download aria-hidden="true" />
            {busy === "all"
              ? label("Preparing ZIP…", "正在打包…")
              : open
                ? label(`Download all (${saved})`, `下载全部（${saved}）`)
                : label(`Download turn ZIP (${saved})`, `下载本轮 ZIP（${saved} 个文件）`)}
          </button>
        )}
        {(saved >= 2 || open) && (
          <button
            type="button"
            className="turn-file-select"
            aria-expanded={open}
            aria-controls={open ? panelId : undefined}
            disabled={!!busy}
            onClick={() => choose(open ? null : new Map())}
          >
            {open ? label("Cancel selection", "取消选择") : label("Choose files", "选择文件")}
          </button>
        )}
        <span role="status">
          {partial
            ? label(
                "Verified snapshots linked in loaded replies only",
                "仅统计本轮已加载回复中的文件快照",
              )
            : label("Verified snapshots linked in this turn", "本轮回复中的文件 · 仅含已核验快照")}
          {saved < 2 && saved + omitted > 0 && label(` · ${saved} available`, ` · ${saved} 个可用`)}
          {omitted > 0 && label(` · ${omitted} excluded`, ` · ${omitted} 个未纳入`)}
          {pending > 0 && label(` · ${pending} pending`, ` · ${pending} 个待核验`)}
        </span>
        {retryable > 0 && (
          <button
            type="button"
            className="turn-file-archive-recheck"
            disabled={!!busy}
            onClick={() => {
              setError("");
              archive.recheck();
            }}
          >
            {label(`Recheck (${retryable})`, `重新核验（${retryable} 个）`)}
          </button>
        )}
        {selection && (
          <div className="turn-file-picker" id={panelId} ref={panel}>
            <div className="turn-file-picker-tools">
              <button
                type="button"
                disabled={!!busy || !choices.length}
                onClick={() => choose(versions)}
              >
                {label("Select all", "全选")}
              </button>
              <button
                type="button"
                disabled={!!busy || !selection.size}
                onClick={() => choose(new Map())}
              >
                {label("Clear selection", "清空选择")}
              </button>
              <button
                className="turn-file-selected-download"
                type="button"
                disabled={!!busy || !selection.size || !!stale.size}
                onClick={() => void download(selection)}
              >
                {busy === "selected"
                  ? label("Preparing…", "准备中…")
                  : label(`Download selected (${selection.size})`, `下载所选（${selection.size}）`)}
              </button>
            </div>
            <div
              className="turn-file-options"
              role="group"
              aria-label={label("Turn snapshots", "本轮文件快照")}
            >
              {[...stale].map((path) => (
                <label key={path} className="turn-file-stale">
                  <input
                    type="checkbox"
                    checked
                    disabled={!!busy}
                    onChange={() => toggle(path, selection.get(path)!)}
                  />
                  <bdi>{path}</bdi>
                  <span>{label("Original unavailable", "原快照不可用")}</span>
                </label>
              ))}
              {choices.map(({ path, state }) =>
                stale.has(path) ? null : (
                  <label key={path}>
                    <input
                      type="checkbox"
                      disabled={!!busy}
                      checked={selection.has(path)}
                      onChange={() => toggle(path, state.sha256)}
                    />
                    <bdi>{path}</bdi>
                    {state.size !== undefined && <span>{state.size.toLocaleString()} B</span>}
                  </label>
                ),
              )}
            </div>
          </div>
        )}
        {error && (
          <span role="alert" ref={alert}>
            {error}
          </span>
        )}
      </div>
    );
  },
  (before, after) =>
    before.turnFiles === after.turnFiles &&
    before.turnId === after.turnId &&
    before.partial === after.partial &&
    before.paths.size === after.paths.size &&
    [...before.paths].every((path) => after.paths.has(path)),
);
