import { useSyncExternalStore, type ReactNode } from "react";
import { projectLabel as label } from "../delivery";
import type { TurnFile } from "../turn-files";

const descriptions = {
  saved: label("File snapshot for this turn", "本轮文件快照"),
  pending: label("Waiting for the snapshot", "等待本轮快照"),
  unchanged: label("No content change observed this turn", "本轮未观察到内容变化"),
  unavailable: label("No version saved for this turn", "未保留该回合版本"),
  removed: label("Snapshot deleted", "本轮快照已删除"),
  removing: label("Deleting snapshot…", "正在删除快照…"),
  error: label("Could not verify the snapshot", "暂时无法核实快照"),
};

const unavailable = {
  storage: label("Could not save the snapshot. Check disk space.", "快照保存失败，请检查存储空间"),
  concurrent: label(
    "Concurrent turns or edits prevent identifying this version",
    "并行作答或编辑，无法确定本轮版本",
  ),
  failed: label("Turn did not finish. No snapshot saved.", "本轮任务未完成，未保存快照"),
  unreadable: label(
    "File changed or could not be read as a regular file",
    "文件已变化或无法作为普通文件读取",
  ),
  corrupt: label("Snapshot damaged", "本轮快照已损坏"),
  removed: descriptions.removed,
};

const waitForTurn = () => () => {};

export function TurnFileLink({
  file,
  path,
  waiting,
  preview,
  alt,
  children,
}: {
  file: TurnFile;
  path: string;
  waiting: boolean;
  preview: (image: { src: string; alt: string }) => void;
  alt?: string;
  children?: ReactNode;
}) {
  const state = useSyncExternalStore(
    waiting ? waitForTurn : file.subscribe,
    file.snapshot,
    file.snapshot,
  );
  const saved = state.status === "saved" ? state : undefined;
  const src = saved && alt !== undefined && file.url("raw", saved.sha256);
  const name = path.split("/").pop() || path;
  return (
    <span className="turn-file" data-path={path} data-status={state.status}>
      {src && (
        <button
          type="button"
          className="conversation-image"
          onClick={() => preview({ src, alt: alt || name })}
        >
          <img src={src} alt={alt || name} loading="lazy" />
        </button>
      )}
      <span title={path}>{children || alt || name}</span>
      <small className="turn-file-status file-link-scope" role="status">
        {state.status === "unavailable" && state.reason
          ? unavailable[state.reason]
          : descriptions[state.status]}
      </small>
      {saved && (
        <>
          <a
            className="turn-file-download"
            title={`${path} · SHA-256 ${saved.sha256}`}
            href={file.url("download", saved.sha256)}
            download
          >
            {label("Download original snapshot", "下载原始快照")}
          </a>
          <button
            className="turn-file-remove"
            type="button"
            onClick={() => {
              if (
                window.confirm(
                  label(
                    `Delete this turn’s snapshot of “${path}”? This cannot be undone. The project file will be kept.`,
                    `确认删除本轮「${path}」的快照？此操作无法撤销，当前项目文件会保留。`,
                  ),
                )
              )
                void file.remove(saved.sha256);
            }}
          >
            {label("Delete snapshot", "删除快照")}
          </button>
        </>
      )}
      {!waiting && (state.status === "pending" || state.status === "error") && (
        <button type="button" className="turn-file-refresh" onClick={() => void file.refresh()}>
          {label("Refresh", "刷新")}
        </button>
      )}
    </span>
  );
}
