import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from "react";
import {
  ArrowUp,
  ClipboardList,
  Code2,
  CircleHelp,
  ChevronDown,
  Eye,
  FileText,
  FolderOpen,
  LoaderCircle,
  Paperclip,
  Settings2,
  ShieldAlert,
  ShieldCheck,
  Square,
  X,
} from "lucide-react";
import { DeliveryDetails } from "./DeliveryDetails";
import { projectLabel, webLabel, type Delivery } from "../delivery";
import type { CollaborationMode, ModelOption, UiItem } from "../types";
import type { CompactionStatus, ThreadUsage } from "./SettingsDrawer";
import { ModelPicker } from "./ModelPicker";
import { EffortPicker } from "./EffortPicker";
import { ComposerPicker } from "./ComposerPicker";
import { MOBILE_LAYOUT_QUERY } from "../hooks/useMobileViewport";
import { DraftSubmissions } from "../draft-submissions";
import { uploadSizeLabel, type UploadLimit } from "../../server/upload-limits";

export type ComposerAttachment = {
  id: string;
  name: string;
  mime: string;
  kind: "image" | "audio" | "text" | "file";
  data: string;
  size: number;
};
export type ComposerHandle = {
  insertDraft: (scope: string, text: string) => boolean;
};
type ComposerDraft = { text: string; attachments: ComposerAttachment[]; submissionId?: string };
const hasDraft = (draft: ComposerDraft) => Boolean(draft.text || draft.attachments.length);

function resizeComposerInput(element: HTMLTextAreaElement | null) {
  if (!element) return;
  const scrollTop = element.scrollTop;
  element.style.height = "auto";
  element.style.overflowY = "hidden";
  if (!element.value) {
    element.style.removeProperty("height");
    element.scrollTop = 0;
    return;
  }
  const maximum = Number.parseFloat(getComputedStyle(element).maxHeight) || 160;
  element.style.height = `${Math.min(element.scrollHeight, maximum)}px`;
  const overflowing = element.scrollHeight > element.clientHeight;
  element.style.overflowY = overflowing ? "auto" : "hidden";
  element.scrollTop = overflowing ? scrollTop : 0;
}

export type PermissionPreset = "ask" | "full" | "read-only" | "config";
const textTypes = new Set([
  "text/plain",
  "text/markdown",
  "application/json",
  "application/xml",
  "application/javascript",
  "application/typescript",
]);
const asDataUrl = (file: File) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
const isTextFile = (file: File) =>
  file.type.startsWith("text/") ||
  textTypes.has(file.type) ||
  /\.(txt|md|mdx|json|jsonc|ya?ml|xml|csv|tsv|tsx?|jsx?|mjs|cjs|py|rs|go|java|c|cc|cpp|h|hpp|css|scss|sass|less|html?|sh|bash|zsh|fish|toml|ini|conf|cfg|log|sql|graphql|gql|vue|svelte|kt|kts|swift|rb|php|scala|lua|r|ps1|bat|cmd|diff|patch)$/i.test(
    file.name,
  );
const fileKind = (file: File): ComposerAttachment["kind"] =>
  file.type.startsWith("image/")
    ? "image"
    : file.type.startsWith("audio/")
      ? "audio"
      : isTextFile(file)
        ? "text"
        : "file";
const kindLabel = (kind: ComposerAttachment["kind"]) =>
  kind === "image" ? "Image" : kind === "audio" ? "Audio" : kind === "text" ? "Text file" : "File";

const compactNumber = (value: number) =>
  new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 }).format(value);
const permissionLabels: Record<PermissionPreset, string> = {
  ask: "Ask when needed",
  full: "Full access",
  "read-only": "Read-only",
  config: "Use config.toml",
};

function PermissionPicker({
  permission,
  disabled,
  onPermission,
}: {
  permission: PermissionPreset;
  disabled: boolean;
  onPermission: (permission: PermissionPreset) => void;
}) {
  const values = Object.keys(permissionLabels) as PermissionPreset[];
  const activeLabel = permissionLabels[permission];
  const icons = { ask: ShieldCheck, full: ShieldAlert, "read-only": Eye, config: Settings2 };
  return (
    <ComposerPicker
      kind="permission"
      label="Permission for all sessions"
      icon={icons[permission]}
      value={permission}
      disabled={disabled}
      title={`${activeLabel} · All sessions · Applies from the next turn`}
      note="All sessions · Next turns and queued tasks"
      options={values.map((value) => ({
        value,
        label: permissionLabels[value],
        description:
          value === "config"
            ? "Follow each workspace's Codex configuration"
            : value === "full"
              ? "No sandbox or approval prompts"
              : value === "ask"
                ? "Workspace access with approvals"
                : "Inspect files without changes",
      }))}
      onChange={(value) => onPermission(value as PermissionPreset)}
    />
  );
}

export function Composer({
  ref,
  running,
  sending = false,
  queued = false,
  allowQueue = false,
  queuedMessages = [],
  cancelQueued,
  restoreDraft,
  submissionReceipts,
  uploadLimit,
  draftKey,
  disabled,
  send,
  stop,
  models,
  model,
  effort,
  permission,
  permissionError,
  delivery,
  readOnly = false,
  offline = false,
  workspace,
  onChooseWorkspace,
  threadUsage,
  compaction,
  onModel,
  onEffort,
  onPermission,
  mode,
  onMode,
  pendingQuestions = 0,
  pendingApprovals = 0,
  blockingQuestion = false,
  onAnswerQuestion,
  onReviewApproval,
  placeholder = "Ask Codex to work on your code",
}: {
  ref?: Ref<ComposerHandle>;
  running: boolean;
  sending?: boolean;
  queued?: boolean;
  allowQueue?: boolean;
  queuedMessages?: Extract<UiItem, { type: "user_message" }>[];
  cancelQueued?: (messageId: string) => void;
  restoreDraft?: {
    id: string;
    threadId: string;
    text: string;
    attachments: ComposerAttachment[];
    submissionId?: string;
    preserveCurrent?: boolean;
  } | null;
  submissionReceipts: ReadonlyMap<string, boolean>;
  uploadLimit: UploadLimit;
  draftKey: string;
  disabled: boolean;
  send: (text: string, attachments: ComposerAttachment[], submissionId: string) => Promise<boolean>;
  stop: () => void;
  models: ModelOption[];
  model: string;
  effort: string;
  permission: PermissionPreset;
  permissionError?: string;
  delivery?: Delivery;
  readOnly?: boolean;
  offline?: boolean;
  workspace: string;
  onChooseWorkspace?: () => void;
  threadUsage: ThreadUsage | null;
  compaction: CompactionStatus;
  onModel: (model: string) => void;
  onEffort: (effort: string) => void;
  onPermission?: (permission: PermissionPreset) => void;
  mode: CollaborationMode;
  onMode: (mode: CollaborationMode) => void;
  pendingQuestions?: number;
  pendingApprovals?: number;
  blockingQuestion?: boolean;
  onAnswerQuestion: () => void;
  onReviewApproval: () => void;
  placeholder?: string;
}) {
  const unavailable = disabled || sending;
  const label = delivery ? projectLabel : webLabel;
  const lockedByTask = running && !allowQueue;
  const [text, setText] = useState("");
  const [attachments, setAttachments] = useState<ComposerAttachment[]>([]);
  const drafts = useRef(new Map<string, ComposerDraft>());
  const submissions = useRef(new DraftSubmissions());
  const alternateDrafts = useRef(new Map<string, ComposerDraft[]>());
  const [alternateCount, setAlternateCount] = useState(0);
  const currentDraftKey = useRef(draftKey);
  const currentDraft = useRef({ text, attachments });
  const attachmentTarget = useRef<{ key: string } | null>(null);
  const restoredDraftId = useRef("");
  currentDraft.current = { text, attachments };
  const [attachmentError, setAttachmentError] = useState("");
  const [preview, setPreview] = useState<ComposerAttachment | null>(null);
  const submitting = useRef(false);
  const adding = useRef(false);
  const composing = useRef(false);
  const [addingFiles, setAddingFiles] = useState(false);
  const [draggingFiles, setDraggingFiles] = useState(false);
  const fileDragDepth = useRef(0);
  const attachmentsDisabled = unavailable || lockedByTask || addingFiles;
  const area = useRef<HTMLTextAreaElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const wrapper = useRef<HTMLDivElement>(null);
  useImperativeHandle(ref, () => ({
    insertDraft(scope, addition) {
      if (
        scope !== currentDraftKey.current ||
        unavailable ||
        lockedByTask ||
        submitting.current ||
        composing.current ||
        !addition.trim()
      )
        return false;
      const current = currentDraft.current;
      const next = current.text ? `${current.text}\n\n${addition}` : addition;
      currentDraft.current = { ...current, text: next };
      submissions.current.edit(scope);
      setText(next);
      area.current?.focus();
      return true;
    },
  }));
  useEffect(() => {
    fileDragDepth.current = 0;
    setDraggingFiles(false);
  }, [draftKey, attachmentsDisabled]);
  useLayoutEffect(() => {
    if (currentDraftKey.current === draftKey) return;
    const previousKey = currentDraftKey.current;
    drafts.current.set(previousKey, currentDraft.current);
    const firstWorkspace =
      previousKey === "workspace:unselected" &&
      draftKey.startsWith("workspace:") &&
      draftKey !== previousKey;
    const createdThread =
      previousKey.startsWith("workspace:") && draftKey.startsWith("thread:") && submitting.current;
    const existing = drafts.current.get(draftKey);
    const transferring =
      (firstWorkspace || createdThread) &&
      (hasDraft(currentDraft.current) || attachmentTarget.current?.key === previousKey);
    if (transferring && existing && hasDraft(existing)) {
      const alternates = alternateDrafts.current.get(draftKey) || [];
      alternates.push(existing);
      alternateDrafts.current.set(draftKey, alternates);
    }
    const next = transferring ? currentDraft.current : existing || { text: "", attachments: [] };
    if (firstWorkspace || createdThread) {
      submissions.current.transfer(previousKey, draftKey);
      drafts.current.delete(previousKey);
      if (attachmentTarget.current?.key === previousKey) attachmentTarget.current.key = draftKey;
    }
    currentDraftKey.current = draftKey;
    currentDraft.current = next;
    setText(next.text);
    setAttachments(next.attachments);
    setAlternateCount(alternateDrafts.current.get(draftKey)?.length || 0);
    setAttachmentError("");
    setPreview(null);
  }, [draftKey]);
  const settleSubmission = (id: string, accepted: boolean) => {
    const key = submissions.current.settle(id, accepted);
    if (!key) return;
    drafts.current.delete(key);
    if (currentDraftKey.current === key) {
      currentDraft.current = { text: "", attachments: [] };
      setText("");
      setAttachments([]);
      setAttachmentError("");
    }
  };
  useEffect(() => {
    for (const [id, accepted] of submissionReceipts) settleSubmission(id, accepted);
  }, [submissionReceipts]);
  useEffect(() => {
    const element = wrapper.current;
    const parent = element?.closest<HTMLElement>(".chat-main");
    if (!element || !parent) return;
    const measure = () =>
      parent.style.setProperty("--composer-height", `${element.getBoundingClientRect().height}px`);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => {
      observer.disconnect();
      parent.style.removeProperty("--composer-height");
    };
  }, []);
  useLayoutEffect(() => {
    resizeComposerInput(area.current);
  }, [text]);
  useEffect(() => {
    const element = area.current;
    if (!element) return;
    const resize = () => resizeComposerInput(element);
    let width = -1;
    const observer = new ResizeObserver(([entry]) => {
      if (!entry || entry.contentRect.width === width) return;
      width = entry.contentRect.width;
      resize();
    });
    observer.observe(element);
    window.addEventListener("resize", resize);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", resize);
    };
  }, []);
  useEffect(() => {
    if (!preview) return;
    const close = (event: KeyboardEvent) => event.key === "Escape" && setPreview(null);
    addEventListener("keydown", close);
    return () => removeEventListener("keydown", close);
  }, [preview]);
  useEffect(() => {
    if (
      restoreDraft &&
      restoreDraft.id !== restoredDraftId.current &&
      !addingFiles &&
      draftKey === `thread:${restoreDraft.threadId}`
    ) {
      restoredDraftId.current = restoreDraft.id;
      if (restoreDraft.submissionId && submissionReceipts.get(restoreDraft.submissionId)) return;
      const current = currentDraft.current;
      const same =
        current.text === restoreDraft.text &&
        current.attachments.length === restoreDraft.attachments.length &&
        current.attachments.every((item, index) => item.id === restoreDraft.attachments[index].id);
      if (!same && hasDraft(current)) {
        const key = currentDraftKey.current;
        const alternates = alternateDrafts.current.get(key) || [];
        if (restoreDraft.preserveCurrent) {
          alternates.push({
            text: restoreDraft.text,
            attachments: restoreDraft.attachments,
            submissionId: restoreDraft.submissionId,
          });
          alternateDrafts.current.set(key, alternates);
          setAlternateCount(alternates.length);
          return;
        }
        alternates.push(current);
        alternateDrafts.current.set(key, alternates);
        setAlternateCount(alternates.length);
      }
      currentDraft.current = { text: restoreDraft.text, attachments: restoreDraft.attachments };
      submissions.current.edit(currentDraftKey.current);
      if (restoreDraft.submissionId)
        submissions.current.restore(currentDraftKey.current, restoreDraft.submissionId);
      setText(restoreDraft.text);
      setAttachments(restoreDraft.attachments);
      area.current?.focus();
    }
  }, [restoreDraft, addingFiles, draftKey, submissionReceipts]);
  const switchDraft = () => {
    const key = currentDraftKey.current;
    const alternates = alternateDrafts.current.get(key);
    if (!alternates?.length || adding.current || submitting.current) return;
    const next = alternates.shift()!;
    if (hasDraft(currentDraft.current)) alternates.push(currentDraft.current);
    if (!alternates.length) alternateDrafts.current.delete(key);
    setAlternateCount(alternates.length);
    currentDraft.current = next;
    submissions.current.edit(key);
    if (next.submissionId) submissions.current.restore(key, next.submissionId);
    setText(next.text);
    setAttachments(next.attachments);
    setAttachmentError("");
    setPreview(null);
    area.current?.focus();
  };
  const submit = async () => {
    if (
      (!text.trim() && !attachments.length) ||
      lockedByTask ||
      sending ||
      disabled ||
      submitting.current ||
      adding.current ||
      composing.current
    )
      return;
    submitting.current = true;
    const submissionId = submissions.current.begin(currentDraftKey.current);
    try {
      if (await send(text.trim(), attachments, submissionId)) settleSubmission(submissionId, true);
    } catch (error) {
      setAttachmentError(
        error instanceof Error ? error.message : "Could not send; your draft is preserved",
      );
    } finally {
      submitting.current = false;
    }
  };
  const addFiles = async (files: FileList | File[] | null) => {
    if (!files || adding.current) return;
    adding.current = true;
    const target = { key: currentDraftKey.current };
    attachmentTarget.current = target;
    setAddingFiles(true);
    setAttachmentError("");
    try {
      const { maxFiles, maxFileBytes, maxTotalBytes } = uploadLimit;
      const remaining = Math.max(0, maxFiles - attachments.length);
      if (files.length > remaining) setAttachmentError(`Choose at most ${maxFiles} attachments`);
      const next: ComposerAttachment[] = [];
      let totalSize = attachments.reduce((sum, attachment) => sum + attachment.size, 0);
      for (const file of Array.from(files).slice(0, remaining)) {
        if (file.size > maxFileBytes) {
          setAttachmentError(
            `${file.name} exceeds the ${uploadSizeLabel(maxFileBytes)} attachment limit. Upload large files from the Files panel.`,
          );
          continue;
        }
        if (totalSize + file.size > maxTotalBytes) {
          setAttachmentError(
            `Attachments exceed the ${uploadSizeLabel(maxTotalBytes)} total limit. Upload large files from the Files panel.`,
          );
          continue;
        }
        const kind = fileKind(file);
        totalSize += file.size;
        next.push({
          id: crypto.randomUUID(),
          name: file.name,
          mime:
            file.type ||
            (kind === "image"
              ? "image/png"
              : kind === "audio"
                ? "audio/*"
                : kind === "text"
                  ? "text/plain"
                  : "application/octet-stream"),
          kind,
          data: await asDataUrl(file),
          size: file.size,
        });
      }
      submissions.current.edit(target.key);
      if (currentDraftKey.current === target.key) {
        setAttachments((old) => [...old, ...next].slice(0, maxFiles));
      } else {
        const saved = drafts.current.get(target.key) || { text: "", attachments: [] };
        drafts.current.set(target.key, {
          ...saved,
          attachments: [...saved.attachments, ...next].slice(0, maxFiles),
        });
      }
      if (input.current) input.current.value = "";
    } catch (error) {
      setAttachmentError(error instanceof Error ? error.message : "Could not read attachment");
    } finally {
      attachmentTarget.current = null;
      adding.current = false;
      setAddingFiles(false);
    }
  };
  const paste = (event: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(event.clipboardData.items)
      .filter((item) => item.kind === "file")
      .map((item) => item.getAsFile())
      .filter((file): file is File => Boolean(file));
    if (!files.length) return;
    event.preventDefault();
    if (!attachmentsDisabled) void addFiles(files);
  };
  const workspacePath = workspace.replaceAll("\\", "/");
  const workspaceParts = workspacePath.split("/").filter(Boolean);
  const workspaceLabel =
    workspaceParts.length > 2 ? `…/${workspaceParts.slice(-2).join("/")}` : workspacePath;
  const selectedModel = models.find((item) => item.model === model || item.id === model);
  const contextPercent = threadUsage?.modelContextWindow
    ? Math.max(
        0,
        Math.min(100, (threadUsage.last.inputTokens / threadUsage.modelContextWindow) * 100),
      )
    : null;
  if (delivery && readOnly)
    return (
      <div className="composer-wrap" ref={wrapper}>
        <div className="delivery-readonly" role="status">
          {label(
            "This older conversation uses different file paths and is read-only. Download any attachments and upload them again in a new conversation.",
            "旧版会话使用不同的文件路径，仅供查看。可下载旧附件，在新会话中重新上传。",
          )}
        </div>
      </div>
    );
  return (
    <>
      <div className="composer-wrap" ref={wrapper}>
        {pendingApprovals > 0 && (
          <button
            type="button"
            className="question-banner approval-banner"
            onClick={onReviewApproval}
          >
            <ShieldCheck />
            <span>
              {pendingApprovals === 1
                ? "Approval is needed to continue"
                : `${pendingApprovals} approvals need review`}
            </span>
            <b>Review</b>
          </button>
        )}
        {queuedMessages.length > 0 && (
          <section className="composer-queue" aria-label="Message queue">
            <div className="composer-queue-title" role="status">
              {queuedMessages.length} queued {queuedMessages.length === 1 ? "message" : "messages"}
            </div>
            <ol>
              {queuedMessages.map((message, index) => {
                const text =
                  message.text.trim() || message.attachments?.map((file) => file.name).join(", ");
                return (
                  <li key={message.id}>
                    <span title={text}>{text}</span>
                    <button
                      type="button"
                      disabled={disabled && !sending}
                      aria-label={`Cancel queued message ${index + 1}`}
                      title="Cancel queued message"
                      onClick={() => cancelQueued?.(message.id)}
                    >
                      <X aria-hidden="true" />
                    </button>
                  </li>
                );
              })}
            </ol>
          </section>
        )}
        {pendingQuestions > 0 && (
          <button type="button" className="question-banner" onClick={onAnswerQuestion}>
            <CircleHelp />
            <span>
              {blockingQuestion
                ? "Your answer is needed to continue"
                : `${pendingQuestions} question${pendingQuestions === 1 ? "" : "s"} from Codex`}
            </span>
            <b>Answer ↑</b>
          </button>
        )}
        <div className="composer-workspace">
          {delivery ? (
            <DeliveryDetails delivery={delivery} workspace={workspace} />
          ) : (
            onChooseWorkspace && (
              <button
                type="button"
                className={`workspace-trigger${workspace ? "" : " unselected"}`}
                disabled={addingFiles || sending}
                aria-label={
                  workspace ? `Change working folder: ${workspace}` : "Choose working folder"
                }
                title={workspace || "Choose working folder"}
                onClick={onChooseWorkspace}
              >
                <FolderOpen aria-hidden="true" />
                <span className="workspace-trigger-label">Folder</span>
                <span className="workspace-trigger-path">{workspaceLabel || "Choose folder"}</span>
                <ChevronDown aria-hidden="true" />
              </button>
            )
          )}
        </div>
        <div
          className={`composer${draggingFiles && !attachmentsDisabled ? " is-dragging-files" : ""}`}
          onDragEnter={(event) => {
            if (!event.dataTransfer.types.includes("Files")) return;
            event.preventDefault();
            if (attachmentsDisabled) return;
            fileDragDepth.current += 1;
            setDraggingFiles(true);
          }}
          onDragOver={(event) => {
            if (!event.dataTransfer.types.includes("Files")) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = attachmentsDisabled ? "none" : "copy";
          }}
          onDragLeave={() => {
            fileDragDepth.current = Math.max(0, fileDragDepth.current - 1);
            if (!fileDragDepth.current) setDraggingFiles(false);
          }}
          onDrop={(event) => {
            if (!event.dataTransfer.types.includes("Files")) return;
            event.preventDefault();
            fileDragDepth.current = 0;
            setDraggingFiles(false);
            if (!attachmentsDisabled) void addFiles(Array.from(event.dataTransfer.files));
          }}
        >
          {draggingFiles && !attachmentsDisabled && (
            <div className="composer-drop-hint" role="status">
              <Paperclip aria-hidden="true" />
              Drop files to attach
            </div>
          )}
          {alternateCount > 0 && (
            <button
              type="button"
              className="composer-draft-switch"
              disabled={unavailable || lockedByTask || addingFiles}
              onClick={switchDraft}
            >
              Switch to saved draft ({alternateCount})
            </button>
          )}
          {attachments.length > 0 && (
            <div className="attachment-list">
              {attachments.map((attachment) => (
                <div className="attachment-chip" key={attachment.id}>
                  {attachment.kind === "image" ? (
                    <button
                      type="button"
                      className="attachment-preview-button"
                      aria-label={`View ${attachment.name}`}
                      onClick={() => setPreview(attachment)}
                    >
                      <img src={attachment.data} alt="" />
                    </button>
                  ) : (
                    <span>
                      <FileText />
                    </span>
                  )}
                  <div>
                    <b>{attachment.name}</b>
                    <small>
                      {kindLabel(attachment.kind)} ·{" "}
                      {Math.max(1, Math.round(attachment.size / 1024))} KB
                    </small>
                  </div>
                  <button
                    type="button"
                    className="attachment-remove"
                    aria-label={`Remove ${attachment.name}`}
                    onClick={() => {
                      submissions.current.edit(currentDraftKey.current);
                      setAttachments((old) => old.filter((item) => item.id !== attachment.id));
                    }}
                  >
                    <X />
                  </button>
                </div>
              ))}
            </div>
          )}
          {attachments.length > 0 && (
            <p className="attachment-location-hint">
              {delivery
                ? label(
                    "Attachments are saved in Session files and copied to shared Project files. Rename any conflicting files.",
                    "发送后，附件保存在会话文件，并复制到共享的项目文件。同名文件内容不同时请先更名。",
                  )
                : "Attachments will be saved in Session files when sent."}
            </p>
          )}
          {attachmentError && <div className="attachment-error">{attachmentError}</div>}
          {permissionError && (
            <div className="attachment-error" role="alert">
              {permissionError}
            </div>
          )}
          <textarea
            ref={area}
            value={text}
            disabled={!offline && (unavailable || lockedByTask)}
            readOnly={offline}
            rows={1}
            placeholder={
              offline
                ? label("Workbench disconnected", "工作台连接已中断")
                : allowQueue && running
                  ? label("Queue a follow-up message…", "输入下一条消息…")
                  : disabled
                    ? label("Connect to Codex to start…", "等待 Codex 连接…")
                    : queued
                      ? label("Waiting in queue…", "正在排队…")
                      : blockingQuestion
                        ? label("Answer the question above to continue…", "请先回答上方的问题…")
                        : running
                          ? label("Codex is working…", "Codex 正在处理…")
                          : mode === "plan"
                            ? label("Describe what you want to plan…", "描述需要规划的任务…")
                            : placeholder
            }
            onPaste={paste}
            onChange={(event) => {
              submissions.current.edit(currentDraftKey.current);
              setText(event.target.value);
            }}
            onCompositionStart={() => {
              composing.current = true;
            }}
            onCompositionEnd={() => {
              composing.current = false;
            }}
            onKeyDown={(event) => {
              if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229)
                return;
              if (
                event.key === "Enter" &&
                !event.shiftKey &&
                !matchMedia(MOBILE_LAYOUT_QUERY).matches
              ) {
                event.preventDefault();
                submit();
              }
            }}
          />
          <div className="composer-toolbar">
            <div className="composer-tools">
              <input
                ref={input}
                className="attachment-input"
                type="file"
                multiple
                disabled={attachmentsDisabled}
                onChange={(event) => addFiles(event.target.files)}
              />
              <button
                className="attach-button"
                type="button"
                disabled={attachmentsDisabled}
                aria-label={label("Add attachment", "添加附件")}
                title={label("Attach files to this conversation", "添加会话附件")}
                onClick={() => input.current?.click()}
              >
                <Paperclip />
              </button>
              {delivery ? (
                <span className="delivery-model" title={delivery.model}>
                  {delivery.model}
                </span>
              ) : (
                <>
                  <ModelPicker
                    models={models}
                    model={model}
                    effort={effort}
                    onModel={onModel}
                    onEffort={onEffort}
                    disabled={unavailable || running}
                  />
                  <EffortPicker
                    model={selectedModel}
                    effort={effort}
                    disabled={unavailable || running}
                    onEffort={onEffort}
                  />
                </>
              )}
              <button
                type="button"
                className={`mode-toggle ${mode}`}
                disabled={unavailable || running}
                aria-label={
                  mode === "plan"
                    ? label("Plan mode: switch to Code", "切换到执行模式")
                    : label("Code mode: switch to Plan", "切换到规划模式")
                }
                aria-pressed={mode === "plan"}
                title={
                  mode === "plan"
                    ? label("Explore and plan before making changes", "先讨论计划，再执行任务")
                    : label("Work on the task directly", "直接执行任务")
                }
                onClick={() => onMode(mode === "plan" ? "default" : "plan")}
              >
                {mode === "plan" ? <ClipboardList /> : <Code2 />}
                <span>{mode === "plan" ? label("Plan", "规划") : label("Code", "执行")}</span>
              </button>
              {onPermission && !delivery && (
                <PermissionPicker
                  permission={permission}
                  disabled={unavailable}
                  onPermission={onPermission}
                />
              )}
            </div>
            <div className="composer-actions">
              {(contextPercent != null || compaction) && (
                <div
                  className={`context-indicator ${compaction?.status || ""}`}
                  tabIndex={0}
                  aria-label="Context window usage"
                >
                  <span
                    style={{ "--context-used": `${contextPercent || 0}%` } as React.CSSProperties}
                  >
                    <i />
                  </span>
                  <div className="context-tooltip">
                    <b>
                      {compaction?.status === "running" ? "Compacting context…" : "Context window"}
                    </b>
                    {contextPercent != null && threadUsage?.modelContextWindow ? (
                      <>
                        <strong>
                          {contextPercent.toFixed(0)}% used ({(100 - contextPercent).toFixed(0)}%
                          left)
                        </strong>
                        <em>
                          {compactNumber(threadUsage.last.inputTokens)} /{" "}
                          {compactNumber(threadUsage.modelContextWindow)} tokens used
                        </em>
                      </>
                    ) : (
                      <em>Usage appears after the next response</em>
                    )}
                    {compaction?.status === "completed" && (
                      <small>
                        Context compacted
                        {compaction.at ? ` · ${new Date(compaction.at).toLocaleTimeString()}` : ""}
                      </small>
                    )}
                  </div>
                </div>
              )}
              {running && allowQueue && !queued && (
                <button
                  type="button"
                  className="send stop composer-stop"
                  aria-label="Stop"
                  disabled={offline}
                  title="Stop current task"
                  onClick={stop}
                >
                  <Square />
                </button>
              )}
              <button
                className={`send ${lockedByTask ? "stop" : ""}`}
                type="button"
                aria-label={
                  lockedByTask
                    ? label("Stop", "停止")
                    : sending
                      ? label("Sending", "发送中")
                      : running
                        ? label("Queue message", "排队发送")
                        : label("Send", "发送")
                }
                disabled={
                  offline ||
                  (!lockedByTask &&
                    (sending || disabled || addingFiles || (!text.trim() && !attachments.length)))
                }
                onClick={lockedByTask ? stop : submit}
              >
                {lockedByTask ? <Square /> : sending ? <LoaderCircle /> : <ArrowUp />}
              </button>
            </div>
          </div>
        </div>
        <div className="composer-hint">
          {delivery
            ? label(
                "Codex can change project files. The model endpoint may forward data and incur charges. Keep sensitive data out.",
                "Codex 可以修改项目文件。模型入口可能转发数据并产生费用，请勿提交敏感信息。",
              )
            : "Codex can make mistakes. Review changes before committing."}
        </div>
      </div>
      {preview && (
        <div
          className="image-lightbox"
          role="dialog"
          aria-label={preview.name}
          onMouseDown={(event) => event.target === event.currentTarget && setPreview(null)}
        >
          <button type="button" aria-label="Close image preview" onClick={() => setPreview(null)}>
            <X />
          </button>
          <img src={preview.data} alt={preview.name} />
        </div>
      )}
    </>
  );
}
