import {
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronRight,
  Download,
  FileCode2,
  FilePlus2,
  Folder,
  FolderOpen,
  Maximize2,
  MessageSquare,
  Minimize2,
  PanelRight,
  Pencil,
  Save,
  Search,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { projectDisconnected, projectLabel, projectRoot, webLabel } from "../delivery";
import type { FileEntry, FileScope } from "../types";
import { uploadSizeLabel, type UploadLimit } from "../../server/upload-limits";

type WorkspaceFile = {
  path: string;
  content?: string;
  revision?: string;
  size: number;
  previewable: boolean;
  kind?: "text" | "image" | "binary";
  mime?: string;
  reason?: string;
};
const fileSize = (value: number) =>
  value >= 1024 * 1024
    ? `${(value / 1024 / 1024).toFixed(1)} MB`
    : value >= 1024
      ? `${(value / 1024).toFixed(1)} KB`
      : `${value} bytes`;

type UploadProgress = {
  name: string;
  size: number;
  index: number;
  total: number;
  loaded: number | null;
};

function Tree({
  label,
  path,
  load,
  openFile,
  selectDirectory,
  selectedPath,
  busy,
  refresh,
}: {
  label: typeof webLabel;
  path: string;
  load: (path: string) => Promise<FileEntry[]>;
  openFile: (path: string) => void;
  selectDirectory: (path: string) => void;
  selectedPath: string;
  busy: boolean;
  refresh: number;
}) {
  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [open, setOpen] = useState(path === "");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (path && selectedPath.startsWith(`${path}/`)) setOpen(true);
  }, [path, selectedPath]);
  useEffect(() => {
    let live = true;
    if (open) {
      setLoading(true);
      setError("");
      load(path)
        .then((value) => {
          if (live) setEntries(value);
        })
        .catch((reason) => {
          if (live) setError(reason instanceof Error ? reason.message : String(reason));
        })
        .finally(() => {
          if (live) setLoading(false);
        });
    }
    return () => {
      live = false;
    };
  }, [open, path, load, refresh]);
  const toggle = () => {
    selectDirectory(path);
    setOpen((value) => !value);
  };
  if (path && !open)
    return (
      <button className="tree-row folder" disabled={busy} onClick={toggle}>
        <ChevronRight />
        <Folder /> <span>{path.split("/").pop()}</span>
      </button>
    );
  return (
    <div className={path ? "tree-branch" : ""}>
      {path && (
        <button className="tree-row folder" disabled={busy} onClick={toggle}>
          <ChevronDown />
          <FolderOpen /> <span>{path.split("/").pop()}</span>
        </button>
      )}
      {loading ? (
        <p className="file-tree-status" role="status">
          {label("Loading files…", "正在加载文件…")}
        </p>
      ) : error ? (
        <p className="file-tree-status error" role="alert">
          {error}
        </p>
      ) : (
        <>
          {entries.map((entry) =>
            entry.type === "directory" ? (
              <Tree
                label={label}
                key={entry.path}
                path={entry.path}
                load={load}
                openFile={openFile}
                selectDirectory={selectDirectory}
                selectedPath={selectedPath}
                busy={busy}
                refresh={refresh}
              />
            ) : (
              <button
                className={`tree-row file${entry.path === selectedPath ? " selected" : ""}`}
                key={entry.path}
                disabled={busy}
                aria-current={entry.path === selectedPath ? "true" : undefined}
                title={entry.path}
                onClick={() => openFile(entry.path)}
              >
                <span className="tree-indent" />
                <FileCode2 /> <span>{entry.name}</span>
              </button>
            ),
          )}
          {!entries.length && (
            <p className="file-tree-status">
              {path
                ? label("Empty folder", "空文件夹")
                : label(
                    "No files yet. Upload a file to get started.",
                    "暂无文件，可以上传需要处理的材料。",
                  )}
            </p>
          )}
        </>
      )}
    </div>
  );
}

export function FileDrawer({
  scope,
  onScopeChange,
  projectOnly = false,
  readOnly = false,
  offline = false,
  chooseWorkspace,
  sessionRoot,
  close,
  load,
  search,
  read,
  write,
  upload,
  uploadLimit,
  create,
  remove,
  basePath = "/",
  workspace = "",
  workspaceToken = "",
  threadId,
  initialPath = "",
  onSaved,
}: {
  scope: FileScope;
  onScopeChange: (scope: FileScope) => void;
  projectOnly?: boolean;
  readOnly?: boolean;
  offline?: boolean;
  chooseWorkspace: () => void;
  sessionRoot: string;
  close: () => void;
  load: (path: string) => Promise<FileEntry[]>;
  read: (path: string) => Promise<WorkspaceFile>;
  write: (path: string, content: string, revision?: string) => Promise<WorkspaceFile>;
  upload: (directory: string, file: File, onProgress: (loaded: number) => void) => Promise<void>;
  uploadLimit: UploadLimit;
  create: (directory: string, name: string) => Promise<WorkspaceFile>;
  remove: (path: string) => Promise<{ path: string }>;
  basePath?: string;
  workspace?: string;
  workspaceToken?: string;
  threadId?: string;
  search: (query: string) => Promise<{ entries: FileEntry[]; truncated: boolean }>;
  initialPath?: string;
  onSaved?: (path: string, before: string, after: string) => void;
}) {
  const label = projectOnly ? projectLabel : webLabel;
  const [file, setFile] = useState<WorkspaceFile | null>(null);
  const [previewFullscreen, setPreviewFullscreen] = useState(false);
  const [fileError, setFileError] = useState("");
  const [query, setQuery] = useState("");
  const [directory, setDirectory] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [selectedPath, setSelectedPath] = useState("");
  const [loadingPath, setLoadingPath] = useState("");
  const openingRef = useRef(false);
  const openRequestRef = useRef(0);
  const initialOpenedRef = useRef("");
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<UploadProgress | null>(null);
  const uploading = uploadProgress !== null;
  const [notice, setNotice] = useState<{ text: string; error: boolean } | null>(null);
  const [interactionNotice, setInteractionNotice] = useState("");
  const uploadInput = useRef<HTMLInputElement>(null);
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const [creatingFile, setCreatingFile] = useState(false);
  const [searchResult, setSearchResult] = useState<{
    entries: FileEntry[];
    truncated: boolean;
  } | null>(null);
  const [searchError, setSearchError] = useState("");
  const [searching, setSearching] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  useEffect(() => {
    if (!notice || notice.error) return;
    const timer = window.setTimeout(() => setNotice(null), 2200);
    return () => window.clearTimeout(timer);
  }, [notice]);
  useEffect(() => {
    if (!file || offline) setPreviewFullscreen(false);
  }, [file, offline]);
  useEffect(() => {
    if (!previewFullscreen) return;
    const exitFullscreen = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      setPreviewFullscreen(false);
    };
    window.addEventListener("keydown", exitFullscreen);
    return () => window.removeEventListener("keydown", exitFullscreen);
  }, [previewFullscreen]);
  const dirty = editing && draft !== file?.content;
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const busyRef = useRef(false);
  busyRef.current = saving || uploading || creatingFile || deleting || Boolean(loadingPath);
  const mayDiscard = useCallback(
    () =>
      !busyRef.current &&
      (!dirtyRef.current ||
        window.confirm(label("Discard unsaved changes?", "放弃尚未保存的修改？"))),
    [label],
  );
  const requestClose = useCallback(() => {
    if (!mayDiscard()) return false;
    close();
    return true;
  }, [mayDiscard, close]);
  useEffect(() => {
    const handler = (event: Event) => {
      if (!requestClose()) {
        event.preventDefault();
        setInteractionNotice(
          busyRef.current
            ? "Finish the file operation, then open the pending request."
            : "The request is still waiting in the conversation.",
        );
      }
    };
    const beforeWorkspaceChange = (event: Event) => {
      if (!mayDiscard()) {
        event.preventDefault();
        setInteractionNotice(
          busyRef.current
            ? "Finish the file operation before switching conversations."
            : "The current conversation is still open.",
        );
      }
    };
    window.addEventListener("codex:open-interaction", handler);
    window.addEventListener("codex:before-workspace-change", beforeWorkspaceChange);
    return () => {
      window.removeEventListener("codex:open-interaction", handler);
      window.removeEventListener("codex:before-workspace-change", beforeWorkspaceChange);
    };
  }, [requestClose, mayDiscard]);
  const fileScope = `&${new URLSearchParams({ scope, ...(threadId ? { threadId } : { workspaceToken }) })}`;
  const session = scope === "thread";
  const projectFiles = label("Project files", "项目文件");
  const sessionFiles = label("Session files", "会话文件");
  const scopeLabel = session ? sessionFiles : projectFiles;
  const rootPath = session ? sessionRoot : workspace;
  const destination = `${scopeLabel}${directory ? ` / ${directory}` : ""}`;
  const busy = offline || saving || uploading || creatingFile || deleting || Boolean(loadingPath);
  const changeScope = (next: FileScope) => {
    if (next === scope || (next === "thread" ? !threadId : !workspace) || !mayDiscard()) return;
    onScopeChange(next);
    window.requestAnimationFrame(() =>
      document
        .getElementById(next === "thread" ? "session-files-tab" : "project-files-tab")
        ?.focus(),
    );
  };
  useEffect(() => {
    const handler = (event: BeforeUnloadEvent) => {
      if (dirtyRef.current) {
        event.preventDefault();
        event.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, []);
  useEffect(() => {
    let live = true;
    if (!query.trim()) {
      setSearchResult(null);
      setSearching(false);
      return;
    }
    setSearching(true);
    setSearchError("");
    const timer = window.setTimeout(() => {
      void search(query)
        .then((result) => {
          if (live) setSearchResult(result);
        })
        .catch((error) => {
          if (live) setSearchError(String(error));
        })
        .finally(() => {
          if (live) setSearching(false);
        });
    }, 300);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [query, search, refresh]);
  const openFile = useCallback(
    async (path: string, force = false) => {
      if (!mayDiscard() || (openingRef.current && !force)) return;
      const requestId = ++openRequestRef.current;
      openingRef.current = true;
      setSelectedPath(path);
      setLoadingPath(path);
      setFileError("");
      setConfirmDelete(false);
      try {
        const next = await read(path);
        if (requestId !== openRequestRef.current) return;
        setFile(next);
        setDirectory(path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
        setDraft(next.content || "");
        setEditing(false);
        setSaved(false);
      } catch (error) {
        if (requestId !== openRequestRef.current) return;
        setFile(null);
        setFileError(error instanceof Error ? error.message : String(error));
      } finally {
        if (requestId === openRequestRef.current) {
          openingRef.current = false;
          setLoadingPath("");
        }
      }
    },
    [read, mayDiscard],
  );
  useEffect(() => {
    if (!initialPath) {
      initialOpenedRef.current = "";
      return;
    }
    if (initialPath !== initialOpenedRef.current) {
      initialOpenedRef.current = initialPath;
      void openFile(initialPath, true);
    }
  }, [initialPath, openFile]);
  const save = async () => {
    if (!file?.previewable) return;
    setSaving(true);
    setFileError("");
    try {
      const before = file.content || "";
      const next = await write(file.path, draft, file.revision);
      setFile(next);
      setEditing(false);
      setSaved(true);
      onSaved?.(file.path, before, next.content || "");
      window.setTimeout(() => setSaved(false), 1400);
    } catch (error) {
      setFileError(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  };
  const uploadFiles = async (selected: FileList | null) => {
    if (!selected?.length) return;
    const { maxFiles, maxFileBytes, maxTotalBytes } = uploadLimit;
    const files = Array.from(selected);
    if (uploadInput.current) uploadInput.current.value = "";
    if (files.length > maxFiles) {
      setNotice({ text: `Choose at most ${maxFiles} files per upload`, error: true });
      return;
    }
    if (files.reduce((sum, next) => sum + next.size, 0) > maxTotalBytes) {
      setNotice({ text: `Upload batch exceeds ${uploadSizeLabel(maxTotalBytes)}`, error: true });
      return;
    }
    setNotice(null);
    let completed = 0;
    const errors: string[] = [];
    for (const [index, next] of files.entries()) {
      if (next.size > maxFileBytes) {
        errors.push(`${next.name}: exceeds ${uploadSizeLabel(maxFileBytes)}`);
        continue;
      }
      const progress = { name: next.name, size: next.size, index: index + 1, total: files.length };
      setUploadProgress({ ...progress, loaded: null });
      try {
        await upload(directory, next, (loaded) => setUploadProgress({ ...progress, loaded }));
        completed++;
      } catch (error) {
        errors.push(`${next.name}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    setUploadProgress(null);
    if (completed) setRefresh((value) => value + 1);
    setNotice({
      text: errors.length
        ? `${completed} uploaded · ${errors.join("; ")}`
        : `${completed} ${completed === 1 ? "file" : "files"} uploaded to ${destination}`,
      error: errors.length > 0,
    });
  };
  const createNewFile = async () => {
    const name = newName.trim();
    if (!name || !mayDiscard()) return;
    setCreatingFile(true);
    setNotice(null);
    setFileError("");
    try {
      const next = await create(directory, name);
      setRefresh((value) => value + 1);
      setCreating(false);
      setNewName("");
      setFile(next);
      setSelectedPath(next.path);
      setDraft(next.content || "");
      setEditing(false);
      setConfirmDelete(false);
      setNotice({ text: `${next.path} created`, error: false });
    } catch (error) {
      setNotice({ text: error instanceof Error ? error.message : String(error), error: true });
    } finally {
      setCreatingFile(false);
    }
  };
  const deleteCurrentFile = async () => {
    if (!file) return;
    const removedPath = file.path;
    setDeleting(true);
    setFileError("");
    try {
      await remove(removedPath);
      setFile(null);
      setSelectedPath("");
      setEditing(false);
      setConfirmDelete(false);
      setRefresh((value) => value + 1);
      setNotice({ text: `${removedPath} deleted`, error: false });
    } catch (error) {
      setFileError(error instanceof Error ? error.message : String(error));
    } finally {
      setDeleting(false);
    }
  };
  const uploaded = uploadProgress?.loaded ?? 0;
  const waitingForServer = uploadProgress !== null && uploadProgress.loaded === uploadProgress.size;
  const uploadPercent = waitingForServer
    ? 100
    : Math.floor((100 * uploaded) / (uploadProgress?.size || 1));
  return (
    <div
      className="drawer-layer"
      onMouseDown={(event) => event.target === event.currentTarget && requestClose()}
    >
      <section
        className={`file-drawer scope-${scope} ${file || fileError || loadingPath ? "previewing" : ""}${previewFullscreen ? " preview-fullscreen" : ""}`}
      >
        <header>
          <button
            className="mobile-back icon-button"
            aria-label="Back"
            onClick={() => {
              if (!mayDiscard()) return;
              if (file || fileError) {
                setFile(null);
                setFileError("");
                setSelectedPath("");
              } else close();
            }}
          >
            <ArrowLeft />
          </button>
          <div>
            <span>{scopeLabel}</span>
            <b>{file ? file.path.split("/").pop() : label("Files", "文件")}</b>
          </div>
          <button className="icon-button" aria-label="Close files" onClick={requestClose}>
            <X />
          </button>
        </header>
        {offline && (
          <div className="service-error" role="alert">
            {projectDisconnected}
          </div>
        )}
        {interactionNotice && (
          <div className="file-interaction-notice" role="status">
            <span>{interactionNotice}</span>
            <button
              type="button"
              aria-label="Dismiss notice"
              onClick={() => setInteractionNotice("")}
            >
              <X />
            </button>
          </div>
        )}
        <div
          className="file-scope-switch"
          role="tablist"
          aria-label="File location"
          onKeyDown={(event) => {
            if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
            event.preventDefault();
            changeScope(
              event.key === "Home"
                ? "workspace"
                : event.key === "End"
                  ? "thread"
                  : session
                    ? "workspace"
                    : "thread",
            );
          }}
        >
          <button
            id="project-files-tab"
            role="tab"
            tabIndex={session ? -1 : 0}
            aria-selected={!session}
            aria-controls="file-browser-panel"
            disabled={busy || !workspace}
            title={
              workspace
                ? "Source code and project resources"
                : label("The project directory is unavailable", "无法打开项目目录")
            }
            onClick={() => changeScope("workspace")}
          >
            <FolderOpen />
            <span>{projectFiles}</span>
          </button>
          <button
            id="session-files-tab"
            role="tab"
            tabIndex={session ? 0 : -1}
            aria-selected={session}
            aria-controls="file-browser-panel"
            disabled={busy || !threadId}
            title={
              threadId
                ? "Attachments and generated files for this conversation"
                : label("Send a message to start a session", "发送消息后即可查看会话文件")
            }
            onClick={() => changeScope("thread")}
          >
            <MessageSquare />
            <span>{sessionFiles}</span>
          </button>
        </div>
        <div
          id="file-browser-panel"
          role="tabpanel"
          aria-labelledby={session ? "session-files-tab" : "project-files-tab"}
          className="files-body"
          aria-busy={Boolean(loadingPath)}
        >
          <div className="tree-pane" inert={offline}>
            <div className="file-scope-summary">
              <span className="file-scope-icon">
                {session ? <MessageSquare /> : <FolderOpen />}
              </span>
              <div>
                <b>
                  {session
                    ? label("This conversation", "当前会话")
                    : projectOnly
                      ? projectRoot
                      : workspace.replaceAll("\\", "/").split("/").pop() || "Project"}
                </b>
                <p>
                  {readOnly
                    ? label(
                        "Read-only. Download files here and upload them in a new conversation.",
                        "此会话仅供查看。可下载文件，在新会话中重新上传。",
                      )
                    : projectOnly
                      ? session
                        ? label(
                            "Files here stay in this conversation. Edit copies here and download originals from messages. To share files with Codex, use Project files.",
                            "这里的文件只存放在本会话。可编辑附件副本，原件从对应消息下载。供 Codex 处理的材料请上传到项目文件。",
                          )
                        : label(
                            "Shared across conversations. Upload materials here and download results from Codex.",
                            "同一项目的会话共用这些文件。在这里上传材料、下载 Codex 生成的结果。",
                          )
                      : session
                        ? "Attachments & generated files"
                        : "Source code & project resources"}
                </p>
              </div>
            </div>
            <details className="file-storage-location">
              <summary>{label("Storage location", "存储位置")}</summary>
              <code>{rootPath}</code>
            </details>
            {!projectOnly && (
              <button
                className="file-choose-workspace"
                type="button"
                disabled={busy}
                onClick={chooseWorkspace}
              >
                Browse other folders
              </button>
            )}
            <div className="file-controls">
              <label className="search">
                <Search />
                <input
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder={
                    session
                      ? label("Search session files", "搜索会话文件")
                      : label("Search project files", "搜索项目文件")
                  }
                />
              </label>
            </div>
            <div className="file-location-bar">
              <button
                className="workspace-name"
                disabled={busy}
                title={`Back to ${scopeLabel}`}
                onClick={() => setDirectory("")}
              >
                <FolderOpen />
                <span>
                  {directory ||
                    (session
                      ? label("Session root", "会话根目录")
                      : label("Project root", "项目根目录"))}
                </span>
              </button>
              {!readOnly && (
                <div className="file-tree-actions">
                  <button
                    disabled={busy}
                    aria-label="New file"
                    onClick={() => setCreating((value) => !value)}
                  >
                    <FilePlus2 />
                    <span>{label("New", "新建")}</span>
                  </button>
                  <input
                    ref={uploadInput}
                    className="attachment-input"
                    type="file"
                    multiple
                    disabled={busy}
                    onChange={(event) => void uploadFiles(event.target.files)}
                  />
                  <button
                    className="upload-button"
                    disabled={busy}
                    title={`Upload to ${destination}`}
                    aria-label={`Upload files to ${destination}`}
                    onClick={() => uploadInput.current?.click()}
                  >
                    <Upload />
                    <span>
                      {uploading ? label("Uploading…", "上传中…") : label("Upload", "上传")}
                    </span>
                  </button>
                </div>
              )}
            </div>
            {!readOnly && (
              <div className="file-upload-target">
                <Upload />
                <span>
                  {label("Upload to", "上传到")} <b>{destination}</b>
                </span>
              </div>
            )}
            {uploadProgress && (
              <div className="file-upload-progress">
                <div className="file-upload-progress-row">
                  <b title={uploadProgress.name}>{uploadProgress.name}</b>
                  {uploadProgress.total > 1 && (
                    <span>
                      File {uploadProgress.index} of {uploadProgress.total}
                    </span>
                  )}
                </div>
                <progress
                  value={uploadPercent}
                  max={100}
                  aria-label={`Upload progress for ${uploadProgress.name}`}
                />
                <div className="file-upload-progress-row">
                  <span>
                    {fileSize(uploaded)} / {fileSize(uploadProgress.size)}
                  </span>
                  <span>{uploadPercent}%</span>
                </div>
                {waitingForServer && <span role="status">Waiting for the server to save…</span>}
              </div>
            )}
            {creating && (
              <form
                className="new-file-form"
                onSubmit={(event) => {
                  event.preventDefault();
                  void createNewFile();
                }}
              >
                <FilePlus2 />
                <input
                  autoFocus
                  value={newName}
                  onChange={(event) => setNewName(event.target.value)}
                  placeholder="filename.ext"
                />
                <button
                  type="button"
                  aria-label="Cancel new file"
                  onClick={() => {
                    setCreating(false);
                    setNewName("");
                  }}
                >
                  <X />
                </button>
                <button
                  className="primary"
                  type="submit"
                  disabled={creatingFile || !newName.trim()}
                >
                  {creatingFile ? label("Creating…", "创建中…") : label("Create", "创建")}
                </button>
              </form>
            )}
            {notice && (
              <div
                className={`upload-notice ${notice.error ? "error" : ""}`}
                role={notice.error ? "alert" : "status"}
              >
                {notice.text}
              </div>
            )}
            {query.trim() ? (
              <div className="file-search-results">
                {searching ? (
                  <p>{label("Searching…", "正在搜索…")}</p>
                ) : searchError ? (
                  <p role="alert">{searchError}</p>
                ) : (
                  <>
                    {searchResult?.entries.map((entry) => (
                      <button
                        className="tree-row file"
                        key={entry.path}
                        title={entry.path}
                        disabled={busy}
                        onClick={() => void openFile(entry.path)}
                      >
                        <FileCode2 />
                        <span>{entry.path}</span>
                      </button>
                    ))}
                    {!searchResult?.entries.length && (
                      <p>{label("No matching files", "没有匹配的文件")}</p>
                    )}
                    {searchResult?.truncated && (
                      <p>
                        Search limit reached. Use a more specific filename or browse the folder.
                      </p>
                    )}
                  </>
                )}
              </div>
            ) : (
              <Tree
                label={label}
                path=""
                load={load}
                openFile={openFile}
                selectDirectory={setDirectory}
                selectedPath={selectedPath}
                busy={busy}
                refresh={refresh}
              />
            )}
          </div>
          <div className="preview-pane">
            {file ? (
              <>
                <div className="preview-head">
                  <span>
                    <FileCode2 />
                    {file.path}
                  </span>
                  <div className="preview-actions" inert={offline}>
                    <button
                      type="button"
                      aria-label={
                        previewFullscreen ? "Exit full screen preview" : "Full screen preview"
                      }
                      aria-pressed={previewFullscreen}
                      title={
                        previewFullscreen ? "Exit full screen preview (Esc)" : "Full screen preview"
                      }
                      onClick={() => setPreviewFullscreen((value) => !value)}
                    >
                      {previewFullscreen ? <Minimize2 /> : <Maximize2 />}
                      <span>
                        {previewFullscreen
                          ? label("Exit full screen", "退出全屏")
                          : label("Full screen", "全屏")}
                      </span>
                    </button>
                    <a
                      className="download-file"
                      href={`${basePath === "/" ? "" : basePath}/api/files/download?path=${encodeURIComponent(file.path)}${fileScope}`}
                      download={file.path.split("/").pop()}
                      aria-label="Download file"
                    >
                      <Download />
                      <span>{label("Download", "下载")}</span>
                    </a>
                    {!readOnly &&
                      file.kind === "text" &&
                      (editing ? (
                        <>
                          <button
                            onClick={() => {
                              setEditing(false);
                              setDraft(file.content || "");
                            }}
                          >
                            {label("Cancel", "取消")}
                          </button>
                          <button
                            className="primary"
                            disabled={saving || draft === file.content}
                            onClick={save}
                          >
                            <Save />
                            {saving ? label("Saving…", "正在保存…") : label("Save", "保存")}
                          </button>
                        </>
                      ) : (
                        <button onClick={() => setEditing(true)}>
                          {saved ? <Check /> : <Pencil />}
                          {saved ? label("Saved", "已保存") : label("Edit", "编辑")}
                        </button>
                      ))}
                    {!readOnly && (
                      <button
                        className="danger"
                        disabled={busy}
                        aria-label="Delete file"
                        onClick={() => setConfirmDelete(true)}
                      >
                        <Trash2 />
                        <span>{label("Delete", "删除")}</span>
                      </button>
                    )}
                  </div>
                </div>
                {!readOnly && confirmDelete && (
                  <div className="delete-confirm">
                    <span>
                      {label("Delete", "删除")} <b>{file.path.split("/").pop()}</b>
                      {label("? This cannot be undone.", "？删除后无法恢复。")}
                    </span>
                    <div>
                      <button onClick={() => setConfirmDelete(false)}>
                        {label("Cancel", "取消")}
                      </button>
                      <button
                        className="danger"
                        disabled={offline || deleting}
                        onClick={() => void deleteCurrentFile()}
                      >
                        {deleting ? label("Deleting…", "删除中…") : label("Delete", "删除")}
                      </button>
                    </div>
                  </div>
                )}
                {fileError && <div className="file-preview-error">{fileError}</div>}
                {file.kind === "image" ? (
                  <div className="workspace-image-preview">
                    <a
                      href={`${basePath === "/" ? "" : basePath}/api/files/raw?path=${encodeURIComponent(file.path)}${fileScope}`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      <img
                        src={`${basePath === "/" ? "" : basePath}/api/files/raw?path=${encodeURIComponent(file.path)}${fileScope}`}
                        alt={file.path.split("/").pop()}
                      />
                    </a>
                    <small>
                      {file.mime} · {fileSize(file.size)}
                    </small>
                  </div>
                ) : file.previewable ? (
                  editing ? (
                    <textarea
                      className="file-editor"
                      value={draft}
                      onChange={(event) => setDraft(event.target.value)}
                      spellCheck={false}
                    />
                  ) : file.size > 1024 * 1024 ? (
                    <pre className="large-text-preview">{file.content}</pre>
                  ) : (
                    <pre>
                      {(file.content || "").split("\n").map((line, index) => (
                        <span key={index}>
                          <i>{index + 1}</i>
                          {line}
                          {"\n"}
                        </span>
                      ))}
                    </pre>
                  )
                ) : (
                  <div className="preview-unavailable">
                    <FileCode2 />
                    <b>Preview unavailable</b>
                    <p>{file.reason}</p>
                    <a
                      className="preview-download"
                      href={`${basePath === "/" ? "" : basePath}/api/files/download?path=${encodeURIComponent(file.path)}${fileScope}`}
                      download={file.path.split("/").pop()}
                      aria-label="Download file"
                    >
                      <Download />
                      <span>{label("Download file", "下载文件")}</span>
                    </a>
                    <small>
                      {fileSize(file.size)} · The file is available in {scopeLabel.toLowerCase()}.
                    </small>
                  </div>
                )}
              </>
            ) : fileError ? (
              <div className="preview-unavailable error">
                <FileCode2 />
                <b>{label("Could not open file", "无法打开文件")}</b>
                <p>{fileError}</p>
              </div>
            ) : (
              <div className="preview-empty">
                <PanelRight />
                <b>{scopeLabel}</b>
                <p>
                  {session
                    ? label(
                        "Open an attachment or a file generated for this conversation.",
                        "选择附件或本次会话生成的文件。",
                      )
                    : label(
                        "Select a project file to preview or edit.",
                        "选择项目文件进行预览或编辑。",
                      )}
                </p>
              </div>
            )}
          </div>
          {loadingPath && (
            <div className="file-open-overlay" role="status" aria-live="polite">
              <div className="file-open-card">
                <span className="file-open-spinner" aria-hidden="true" />
                <div>
                  <b>Opening file…</b>
                  <small title={loadingPath}>{loadingPath}</small>
                </div>
              </div>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
