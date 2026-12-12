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
  path,
  load,
  openFile,
  selectDirectory,
  selectedPath,
  busy,
  refresh,
}: {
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
          Loading files…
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
              {path ? "Empty folder" : "No files yet. Upload a file to get started."}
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
    if (!file) setPreviewFullscreen(false);
  }, [file]);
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
    () => !busyRef.current && (!dirtyRef.current || window.confirm("Discard unsaved changes?")),
    [],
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
  const scopeLabel = session ? "Session files" : "Project files";
  const rootPath = session ? sessionRoot : workspace;
  const destination = `${scopeLabel}${directory ? ` / ${directory}` : ""}`;
  const busy = saving || uploading || creatingFile || deleting || Boolean(loadingPath);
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
            <b>{file ? file.path.split("/").pop() : "Files"}</b>
          </div>
          <button className="icon-button" aria-label="Close files" onClick={requestClose}>
            <X />
          </button>
        </header>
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
                : "The project directory is unavailable"
            }
            onClick={() => changeScope("workspace")}
          >
            <FolderOpen />
            <span>Project files</span>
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
                : "Send a message to start a session"
            }
            onClick={() => changeScope("thread")}
          >
            <MessageSquare />
            <span>Session files</span>
          </button>
        </div>
        <div
          id="file-browser-panel"
          role="tabpanel"
          aria-labelledby={session ? "session-files-tab" : "project-files-tab"}
          className="files-body"
          aria-busy={Boolean(loadingPath)}
        >
          <div className="tree-pane">
            <div className="file-scope-summary">
              <span className="file-scope-icon">
                {session ? <MessageSquare /> : <FolderOpen />}
              </span>
              <div>
                <b>
                  {session
                    ? "This conversation"
                    : workspace.replaceAll("\\", "/").split("/").pop() || "Project"}
                </b>
                <p>
                  {session ? "Attachments & generated files" : "Source code & project resources"}
                </p>
              </div>
            </div>
            <details className="file-storage-location">
              <summary>Storage location</summary>
              <code>{rootPath}</code>
            </details>
            <button
              className="file-choose-workspace"
              type="button"
              disabled={busy}
              onClick={chooseWorkspace}
            >
              Browse other folders
            </button>
            <div className="file-controls">
              <label className="search">
                <Search />
                <input
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder={session ? "Search session files" : "Search project files"}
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
                <span>{directory || (session ? "Session root" : "Project root")}</span>
              </button>
              <div className="file-tree-actions">
                <button
                  disabled={busy}
                  aria-label="New file"
                  onClick={() => setCreating((value) => !value)}
                >
                  <FilePlus2 />
                  <span>New</span>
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
                  <span>{uploading ? "Uploading…" : "Upload"}</span>
                </button>
              </div>
            </div>
            <div className="file-upload-target">
              <Upload />
              <span>
                Upload to <b>{destination}</b>
              </span>
            </div>
            {uploadProgress && (
              <div className="file-upload-progress">
                <div className="file-upload-progress-row">
                  <b title={uploadProgress.name}>{uploadProgress.name}</b>
                  {uploadProgress.total > 1 && (
                    <span>File {uploadProgress.index} of {uploadProgress.total}</span>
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
                  {creatingFile ? "Creating…" : "Create"}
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
                  <p>Searching…</p>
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
                    {!searchResult?.entries.length && <p>No matching files</p>}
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
                  <div className="preview-actions">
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
                      <span>{previewFullscreen ? "Exit full screen" : "Full screen"}</span>
                    </button>
                    <a
                      className="download-file"
                      href={`${basePath === "/" ? "" : basePath}/api/files/download?path=${encodeURIComponent(file.path)}${fileScope}`}
                      download={file.path.split("/").pop()}
                      aria-label="Download file"
                    >
                      <Download />
                      <span>Download</span>
                    </a>
                    {file.kind === "text" &&
                      (editing ? (
                        <>
                          <button
                            onClick={() => {
                              setEditing(false);
                              setDraft(file.content || "");
                            }}
                          >
                            Cancel
                          </button>
                          <button
                            className="primary"
                            disabled={saving || draft === file.content}
                            onClick={save}
                          >
                            <Save />
                            {saving ? "Saving…" : "Save"}
                          </button>
                        </>
                      ) : (
                        <button onClick={() => setEditing(true)}>
                          {saved ? <Check /> : <Pencil />}
                          {saved ? "Saved" : "Edit"}
                        </button>
                      ))}
                    <button
                      className="danger"
                      disabled={busy}
                      aria-label="Delete file"
                      onClick={() => setConfirmDelete(true)}
                    >
                      <Trash2 />
                      <span>Delete</span>
                    </button>
                  </div>
                </div>
                {confirmDelete && (
                  <div className="delete-confirm">
                    <span>
                      Delete <b>{file.path.split("/").pop()}</b>? This cannot be undone.
                    </span>
                    <div>
                      <button onClick={() => setConfirmDelete(false)}>Cancel</button>
                      <button
                        className="danger"
                        disabled={deleting}
                        onClick={() => void deleteCurrentFile()}
                      >
                        {deleting ? "Deleting…" : "Delete"}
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
                      <span>Download file</span>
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
                <b>Could not open file</b>
                <p>{fileError}</p>
              </div>
            ) : (
              <div className="preview-empty">
                <PanelRight />
                <b>{scopeLabel}</b>
                <p>
                  {session
                    ? "Open an attachment or a file generated for this conversation."
                    : "Select a project file to preview or edit."}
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
