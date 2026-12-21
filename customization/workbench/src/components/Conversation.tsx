import {
  Activity,
  ArrowDown,
  ArrowUpRight,
  Check,
  CheckCircle2,
  ChevronRight,
  ClipboardList,
  Copy,
  Download,
  FileImage,
  GitFork,
  Info,
  LoaderCircle,
  TriangleAlert,
  X,
} from "lucide-react";
import {
  isValidElement,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { markdownLinks } from "../../server/markdown-links";
import type { FileScope, QuestionAnswers, UiItem } from "../types";
import { getBranchableResponseIds, getTurnDurations, getTurnProgress } from "../thread-status";
import { projectLabel, webLabel } from "../delivery";
import { createTurnFiles } from "../turn-files";
import { visibleUserText } from "../user-message";
import {
  markdownUrlTransform,
  normalizeFilePath,
  conversationFile,
  workspaceLinkUrl,
} from "../workspace-links";
import { QuestionCard } from "./QuestionCard";
import { PlanCard } from "./PlanCard";
import { ApprovalCard } from "./ApprovalCard";
import { CodexLogo } from "./CodexLogo";
import { ToolCard } from "./ToolCard";
import { TurnFileArchive } from "./TurnFileArchive";
import { TurnFileLink } from "./TurnFileLink";

type ToolItem = Exclude<
  UiItem,
  {
    type:
      | "user_message"
      | "assistant_message"
      | "generated_image"
      | "approval"
      | "question"
      | "plan"
      | "error"
      | "status";
  }
>;
type AssistantMessage = Extract<UiItem, { type: "assistant_message" }>;
type ActivityItem = ToolItem | AssistantMessage;
type Segment =
  | { type: "item"; item: UiItem }
  | { type: "activity"; id: string; turnId?: string; items: ActivityItem[] };

type Archive = { type: "archive"; turnId: string; paths: Set<string>; partial: boolean };
const links = new WeakMap<AssistantMessage, Set<string>>();

// Read the same Markdown destinations as the recorder, including replies in
// collapsed activity groups. Only the snapshot store can authorize a download.
function withArchives(
  segments: Segment[],
  active: UiItem[],
  workspace: string,
  sessionDirectory: string,
  inheritedDirectories: string[],
  partialTurn?: string,
): (Segment | Archive)[] {
  const skip = new Set(active.map((item) => item.turnId));
  const turns = new Map<string, { paths: Set<string>; last: Segment }>();
  for (const segment of segments) {
    for (const item of segment.type === "activity" ? segment.items : [segment.item]) {
      const id = item.turnId;
      if (item.type !== "assistant_message" || !id || skip.has(id)) continue;
      if (item.streaming) {
        skip.add(id);
        continue;
      }
      const paths = turns.get(id)?.paths ?? new Set<string>();
      turns.set(id, { paths, last: segment });
      let destinations = links.get(item);
      if (!destinations) {
        try {
          destinations = markdownLinks(item.text);
        } catch {
          skip.add(id);
          continue;
        }
        links.set(item, destinations);
      }
      for (const href of destinations) {
        const file = conversationFile(
          markdownUrlTransform(href, "href"),
          workspace,
          sessionDirectory,
          inheritedDirectories,
          true,
        );
        if (file?.scope === "workspace" && !file.unavailable) paths.add(file.path);
      }
    }
  }
  const after = new Map<Segment, Archive>();
  for (const [turnId, { paths, last }] of turns)
    if (!skip.has(turnId) && paths.size > 1)
      after.set(last, { type: "archive", turnId, paths, partial: turnId === partialTurn });
  return segments.flatMap<Segment | Archive>((segment) => {
    const archive = after.get(segment);
    return archive ? [segment, archive] : [segment];
  });
}

const isToolItem = (item: UiItem): item is ToolItem =>
  item.type === "thinking" ||
  item.type === "command" ||
  item.type === "file_read" ||
  item.type === "file_change";

function groupItems(items: UiItem[]): Segment[] {
  // Older histories may omit the message phase. Only infer progress when a
  // tool call and a later assistant response occur in the same turn.
  const inferredProgress = new Set<number>();
  const later = new Map<string, { answer: boolean; tool: boolean }>();
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index];
    if (!item.turnId) continue;
    if (["user_message", "question", "approval", "plan", "error"].includes(item.type)) {
      later.delete(item.turnId);
      continue;
    }
    const state = later.get(item.turnId) || { answer: false, tool: false };
    if (item.type === "assistant_message") {
      const inferred = !item.phase && !item.streaming && state.answer && state.tool;
      if (inferred) inferredProgress.add(index);
      else if (item.phase !== "commentary" && (item.text || item.streaming)) state.answer = true;
    } else if (isToolItem(item) && state.answer) state.tool = true;
    later.set(item.turnId, state);
  }
  const result: Segment[] = [];
  for (const [index, item] of items.entries()) {
    if (item.type === "assistant_message" && !item.text && !item.streaming) continue;
    const activity =
      isToolItem(item) ||
      (item.type === "assistant_message" &&
        (item.phase === "commentary" || inferredProgress.has(index)));
    const last = result.at(-1);
    if (
      activity &&
      last?.type === "activity" &&
      (!last.turnId || !item.turnId || last.turnId === item.turnId)
    ) {
      last.items.push(item as ActivityItem);
      last.turnId ||= item.turnId;
    } else if (activity)
      result.push({
        type: "activity",
        id: `activity-${item.id}`,
        turnId: item.turnId,
        items: [item as ActivityItem],
      });
    else result.push({ type: "item", item });
  }
  return result;
}

function StatusLine({
  item,
  projectOnly,
}: {
  item: Extract<UiItem, { type: "status" }>;
  projectOnly: boolean;
}) {
  const title =
    projectOnly && item.title === "Turn interrupted"
      ? projectLabel(
          "Interrupted. Changes already written to project files are kept.",
          "已中断，已写入的项目文件会保留。",
        )
      : item.title;
  const Icon = item.title.includes("Plan")
    ? ClipboardList
    : item.tone === "success"
      ? CheckCircle2
      : item.tone === "warning"
        ? TriangleAlert
        : Info;
  return (
    <section className={`status-line ${item.tone || "info"}`}>
      <Icon />
      <div>
        <b>{title}</b>
        {item.detail && <pre>{item.detail}</pre>}
      </div>
    </section>
  );
}

type FileContext = {
  workspace: string;
  sessionDirectory: string;
  inheritedDirectories: string[];
  threadId: string;
  prefix: string;
  fileScope: string;
  projectOnly: boolean;
  turnFiles: ReturnType<typeof createTurnFiles>;
  runningTurnId?: string;
  openFile: (path: string, scope?: FileScope) => void;
  setPreviewImage: (image: { src: string; alt: string }) => void;
};

type ActivityGroupProps = FileContext & {
  items: ActivityItem[];
  active: boolean;
  durationMs?: number;
  startedAt?: number;
};

function formatDuration(milliseconds: number) {
  const seconds = Math.max(1, Math.round(milliseconds / 1000));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  return [hours && `${hours}h`, minutes && `${minutes}m`, `${seconds % 60}s`]
    .filter(Boolean)
    .join(" ");
}

function ActivityDuration({ startedAt, durationMs }: { startedAt?: number; durationMs?: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (startedAt === undefined) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [startedAt]);
  const elapsed = startedAt === undefined ? durationMs : now - startedAt;
  if (elapsed === undefined) return null;
  return (
    <span
      className="activity-duration"
      title={startedAt === undefined ? "Total turn duration" : "Elapsed turn duration"}
    >
      {formatDuration(elapsed)}
    </span>
  );
}

const ActivityGroup = memo(
  function ActivityGroup({ items, active, durationMs, startedAt, ...context }: ActivityGroupProps) {
    const [open, setOpen] = useState(false);
    const count = (type: ActivityItem["type"]) => items.filter((item) => item.type === type).length;
    const failed = items.filter(
      (item) => item.type === "command" && item.status === "error",
    ).length;
    const summary =
      [
        [count("file_change"), "file"],
        [count("file_read"), "file read"],
        [count("command"), "command"],
        [count("thinking"), "reasoning step"],
        [count("assistant_message"), "progress update"],
      ]
        .filter(([total]) => total)
        .map(([total, label]) => `${total} ${label}${total === 1 ? "" : "s"}`)
        .join(", ") || `${items.length} activities`;
    return (
      <section className={`activity-group ${active ? "running" : ""}`}>
        <button
          type="button"
          className="activity-toggle"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
        >
          <span className="activity-icon">{active ? <LoaderCircle /> : <Activity />}</span>
          <span className="activity-label">
            <b>{active ? "Working" : "Work details"}</b>
            <small title={active ? "Codex is reasoning and using tools" : summary}>
              {failed > 0 && <em className="activity-error">{failed} failed · </em>}
              {active ? "Codex is reasoning and using tools" : summary}
            </small>
          </span>
          <ActivityDuration startedAt={startedAt} durationMs={durationMs} />
          <ChevronRight className={`activity-chevron ${open ? "open" : ""}`} />
        </button>
        {open && (
          <div className="activity-list">
            {items.map((item) =>
              item.type === "assistant_message" ? (
                <div className="activity-commentary" key={item.id}>
                  <small>Progress update</small>
                  <div className="assistant-body">
                    <MarkdownBody text={item.text} turnId={item.turnId} {...context} />
                    {item.streaming && <span className="stream-cursor" />}
                  </div>
                </div>
              ) : (
                <ToolCard item={item} key={item.id} />
              ),
            )}
          </div>
        )}
      </section>
    );
  },
  (before, after) =>
    before.active === after.active &&
    before.durationMs === after.durationMs &&
    before.startedAt === after.startedAt &&
    before.items.length === after.items.length &&
    before.items.every((item, index) => item === after.items[index]) &&
    before.workspace === after.workspace &&
    before.sessionDirectory === after.sessionDirectory &&
    before.threadId === after.threadId &&
    before.prefix === after.prefix &&
    before.fileScope === after.fileScope &&
    before.projectOnly === after.projectOnly &&
    before.turnFiles === after.turnFiles &&
    before.runningTurnId === after.runningTurnId &&
    before.openFile === after.openFile &&
    before.setPreviewImage === after.setPreviewImage &&
    before.inheritedDirectories.length === after.inheritedDirectories.length &&
    before.inheritedDirectories.every(
      (directory, index) => directory === after.inheritedDirectories[index],
    ),
);

function MessageTime({ value }: { value?: number }) {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const label = new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
  return (
    <time className="message-time" dateTime={date.toISOString()} title={date.toLocaleString()}>
      {label}
    </time>
  );
}

function UserMessageText({ text }: { text: string }) {
  const [expanded, setExpanded] = useState(false);
  const long = text.length > 480 || text.split("\n").length > 6;
  return (
    <>
      <p className={long && !expanded ? "user-text collapsed" : "user-text"}>{text}</p>
      {long && (
        <button
          type="button"
          className="user-text-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? "Show less" : "Show more"}
        </button>
      )}
    </>
  );
}

const cleanCitations = (text: string) => text.replace(/cite[^]+/g, "");
async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    return;
  } catch {
    /* HTTP and older browsers can require the fallback below. */
  }
  const input = document.createElement("textarea");
  input.value = text;
  input.setAttribute("readonly", "");
  input.style.position = "fixed";
  input.style.opacity = "0";
  document.body.appendChild(input);
  input.select();
  const copied = document.execCommand("copy");
  input.remove();
  if (!copied) throw new Error("Copy failed");
}
const extractText = (node: ReactNode): string => {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractText).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) return extractText(node.props.children);
  return "";
};

function CodeBlock({ children, ...props }: { children?: ReactNode } & Record<string, unknown>) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const child = Array.isArray(children) ? children[0] : children;
  const className = isValidElement<{ className?: string }>(child)
    ? child.props.className || ""
    : "";
  const language = /language-([a-zA-Z0-9_+-]+)/.exec(className)?.[1] || "";
  const raw = extractText(children).replace(/\n$/, "");
  return (
    <div className="code-block">
      <div className="code-block-head">
        <span>{language || "code"}</span>
        <button
          type="button"
          className={copied ? "copied" : undefined}
          aria-label={copied ? "Copied code" : "Copy code"}
          onClick={async () => {
            try {
              await copyText(raw);
              setCopied(true);
              window.clearTimeout(timer.current);
              timer.current = window.setTimeout(() => setCopied(false), 1500);
            } catch {
              setCopied(false);
            }
          }}
        >
          {copied ? <Check /> : <Copy />}
          <span>{copied ? "Copied" : "Copy"}</span>
        </button>
      </div>
      <pre {...props}>{children}</pre>
    </div>
  );
}

type MessageFiles = FileContext & { turnId?: string };

function snapshotLink(path: string, context: MessageFiles, alt?: string, children?: ReactNode) {
  return (
    <TurnFileLink
      file={context.turnFiles(context.turnId, path)}
      path={path}
      waiting={!!context.turnId && context.turnId === context.runningTurnId}
      preview={context.setPreviewImage}
      alt={alt}
    >
      {children}
    </TurnFileLink>
  );
}

function imageUrl(
  src: string,
  {
    workspace,
    sessionDirectory,
    inheritedDirectories,
    projectOnly,
    prefix,
    fileScope,
  }: FileContext,
) {
  if (/^(data:|blob:)/i.test(src)) return src;
  if (/^https?:/i.test(src)) return projectOnly ? undefined : src;
  const normalized = normalizeFilePath(src);
  if (!projectOnly && normalized.startsWith("/") && normalized.includes("/generated_images/"))
    return `${prefix}/api/generated-images/raw?path=${encodeURIComponent(normalized)}`;
  const local = conversationFile(
    src,
    workspace,
    sessionDirectory,
    inheritedDirectories,
    projectOnly,
  );
  if (projectOnly && local?.scope === "workspace" && !local.unavailable)
    return { path: local.path };
  return local && !local.unavailable
    ? `${prefix}/api/files/raw?path=${encodeURIComponent(local.path)}&scope=${local.scope}${local.ownerThreadId ? `&threadId=${encodeURIComponent(local.ownerThreadId)}` : fileScope}`
    : projectOnly
      ? undefined
      : src;
}

function imagePreview(src: string, alt: string, context: MessageFiles) {
  const image = imageUrl(src, context);
  if (!image)
    return (
      <span className="unavailable-file-link">
        {alt ||
          (context.projectOnly
            ? projectLabel("Cannot preview images outside the project", "无法预览项目外图片")
            : "无法预览项目外图片")}
      </span>
    );
  if (typeof image !== "string") return snapshotLink(image.path, context, alt);
  return (
    <button
      type="button"
      className="conversation-image"
      onClick={() => context.setPreviewImage({ src: image, alt })}
    >
      <img src={image} alt={alt} loading="lazy" />
    </button>
  );
}

const MarkdownBody = memo(function MarkdownBody({
  text,
  ...context
}: MessageFiles & { text: string }) {
  const {
    workspace,
    sessionDirectory,
    inheritedDirectories,
    projectOnly,
    threadId,
    prefix,
    fileScope,
    openFile,
    setPreviewImage,
  } = context;
  const label = projectOnly ? projectLabel : webLabel;
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      urlTransform={markdownUrlTransform}
      components={{
        pre: ({ children, ...props }) => <CodeBlock {...props}>{children}</CodeBlock>,
        table: ({ children, ...props }) => (
          <div className="markdown-table">
            <table {...props}>{children}</table>
          </div>
        ),
        a: ({ href = "", children, ...props }) => {
          if (!href)
            return (
              <span className="unavailable-file-link" title="Invalid file link">
                {children}
              </span>
            );
          const local = conversationFile(
            href,
            workspace,
            sessionDirectory,
            inheritedDirectories,
            projectOnly,
          );
          if (!local) {
            const opensInNewTab = /^(https?:|\/\/)/i.test(href);
            return (
              <a
                href={href}
                {...props}
                target={opensInNewTab ? "_blank" : undefined}
                rel={opensInNewTab ? "noopener noreferrer" : undefined}
              >
                {children}
              </a>
            );
          }
          if (local.unavailable)
            return (
              <span
                className="unavailable-file-link"
                title={
                  projectOnly
                    ? projectLabel(
                        "Open project or session files only",
                        "仅支持打开项目文件或会话文件",
                      )
                    : "Use an absolute local file path to open a file outside the project"
                }
              >
                {children}
              </span>
            );
          const isImage = /\.(png|jpe?g|gif|webp|svg|bmp|avif)$/i.test(local.path);
          if (projectOnly && local.scope === "workspace")
            return snapshotLink(
              local.path,
              context,
              isImage ? local.path.split("/").pop() : undefined,
              children,
            );
          if (isImage) {
            const image = `${prefix}/api/files/raw?path=${encodeURIComponent(local.path)}&scope=${local.scope}${local.ownerThreadId ? `&threadId=${encodeURIComponent(local.ownerThreadId)}` : fileScope}`;
            return (
              <span className="assistant-image-link">
                <button
                  type="button"
                  className="conversation-image"
                  onClick={() =>
                    setPreviewImage({ src: image, alt: local.path.split("/").pop() || "Image" })
                  }
                >
                  <img src={image} alt={local.path.split("/").pop()} loading="lazy" />
                </button>
                <a
                  href={`${prefix}/api/files/download?path=${encodeURIComponent(local.path)}&scope=${local.scope}${local.ownerThreadId ? `&threadId=${encodeURIComponent(local.ownerThreadId)}` : fileScope}`}
                  download
                >
                  {children}
                </a>
              </span>
            );
          }
          if (local.ownerThreadId && local.ownerThreadId !== threadId)
            return (
              <a
                className="workspace-file-link file-link-thread"
                title={label("Download from the original session", "从原会话下载")}
                href={`${prefix}/api/files/download?path=${encodeURIComponent(local.path)}&scope=thread&threadId=${encodeURIComponent(local.ownerThreadId)}`}
                download
              >
                {children}
                <small className="file-link-scope">{label("Earlier session", "原会话")}</small>
              </a>
            );
          if (local.scope === "local")
            return (
              <a
                className="workspace-file-link file-link-local"
                title={`Download ${local.path}`}
                href={`${prefix}/api/files/download?${new URLSearchParams({ path: local.path, scope: "local", threadId })}`}
                download
              >
                {children}
                <small className="file-link-scope">Local file</small>
              </a>
            );
          return (
            <a
              className={`workspace-file-link file-link-${local.scope}`}
              title={
                local.scope === "thread"
                  ? label("Open in Session files", "在会话文件中打开")
                  : label("Open in Project files", "在项目文件中打开")
              }
              href={workspaceLinkUrl(local.path, prefix, local.scope, threadId)}
              onClick={(event) => {
                event.preventDefault();
                openFile(local.path, local.scope);
              }}
            >
              {children}
              <small className="file-link-scope">
                {local.scope === "thread"
                  ? label("Session", "会话文件")
                  : label("Project", "项目文件")}
              </small>
            </a>
          );
        },
        img: ({ src = "", alt = "" }) => imagePreview(src, alt, context),
      }}
    >
      {cleanCitations(text)}
    </ReactMarkdown>
  );
});

export function Conversation({
  items,
  threadId,
  activeTurnId,
  running,
  queued = false,
  statusError = "",
  retry,
  scrollRequest,
  workspace,
  workspaceToken,
  projectOnly = false,
  sessionDirectory,
  inheritedDirectories,
  basePath,
  hasEarlier,
  loadingEarlier,
  loadEarlier,
  openFile,
  branch,
  answer,
  implementPlan,
  revisePlan,
  disabled = false,
  emptyCopy,
  emptySuggestions,
  onSelectSuggestion,
}: {
  items: UiItem[];
  threadId: string;
  activeTurnId?: string;
  running: boolean;
  queued?: boolean;
  statusError?: string;
  retry?: (id: string) => void;
  scrollRequest: number;
  workspace: string;
  workspaceToken: string;
  projectOnly?: boolean;
  sessionDirectory: string;
  inheritedDirectories: string[];
  basePath: string;
  hasEarlier: boolean;
  loadingEarlier: boolean;
  loadEarlier: () => void;
  openFile: (path: string, scope?: FileScope) => void;
  branch?: (turnId: string) => void;
  answer: (
    item: Extract<UiItem, { type: "question" }>,
    answers: QuestionAnswers,
    dismiss?: boolean,
  ) => Promise<void>;
  implementPlan: () => Promise<boolean>;
  revisePlan: () => void;
  disabled?: boolean;
  emptyCopy?: { title: string; description: string };
  emptySuggestions?: { label: string; prompt: string }[];
  onSelectSuggestion?: (prompt: string) => void;
}) {
  const scroll = useRef<HTMLDivElement>(null);
  const newestUser = useRef<HTMLElement>(null);
  const lastScrollRequest = useRef(0);
  const prependHeight = useRef(0);
  const copiedTimer = useRef<number | undefined>(undefined);
  const [following, setFollowing] = useState(true);
  const [previewImage, setPreviewImage] = useState<{ src: string; alt: string } | null>(null);
  const [copiedId, setCopiedId] = useState("");
  const segments = useMemo(
    () =>
      groupItems(
        items.map((item) =>
          item.type === "user_message" ? { ...item, text: visibleUserText(item.text) } : item,
        ),
      ),
    [items],
  );
  const turnDurations = useMemo(() => getTurnDurations(items), [items]);
  const progress = useMemo(
    () => getTurnProgress({ items, running, queued, turnId: activeTurnId }),
    [items, running, queued, activeTurnId],
  );
  const displaySegments = useMemo(
    () =>
      projectOnly && threadId
        ? withArchives(
            segments,
            queued ? [] : progress.items,
            workspace,
            sessionDirectory,
            inheritedDirectories,
            hasEarlier ? items.find((item) => item.turnId)?.turnId : undefined,
          )
        : segments,
    [
      projectOnly,
      threadId,
      segments,
      progress,
      queued,
      workspace,
      sessionDirectory,
      inheritedDirectories,
      hasEarlier,
      items,
    ],
  );
  const turnStartedAt = useMemo(() => {
    const starts = progress.items
      .map((item) => item.turnStartedAt)
      .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
    if (starts.length) return Math.min(...starts);
    // Older live histories can omit the turn timing; use the first activity
    // timestamp so time spent waiting in the queue is not included.
    const timestamps = progress.items
      .filter((item) => item.type !== "user_message")
      .map((item) => item.timestamp)
      .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
    return timestamps.length ? Math.min(...timestamps) : undefined;
  }, [progress.items]);
  const activeActivityId = useMemo(() => {
    if (progress.phase !== "working") return;
    // Earlier groups can retain stale running items, including before an answer
    // steered into the same turn. Only the trailing group represents live work.
    const segment = segments.at(-1);
    if (segment?.type !== "activity") return;
    const currentIds = new Set(progress.items.map((item) => item.id));
    if (segment.items.some((item) => currentIds.has(item.id))) return segment.id;
  }, [segments, progress]);
  const showProgress =
    progress.phase === "queued" ||
    progress.phase === "starting" ||
    (progress.phase === "working" && !activeActivityId);
  const branchableItems = useMemo(
    () =>
      disabled
        ? new Set<string>()
        : getBranchableResponseIds({
            items,
            running,
            queued: Boolean(queued),
            turnId: activeTurnId,
          }),
    [items, running, queued, activeTurnId, disabled],
  );
  const latestPlan = [...items].reverse().find((item) => item.type === "plan");
  const lastUserIndex = items.reduce(
    (last, item, index) => (item.type === "user_message" ? index : last),
    -1,
  );
  const blockingQuestion = items.some(
    (item) => item.type === "question" && item.status === "pending" && item.blocking,
  );
  const prefix = basePath === "/" ? "" : basePath;
  const turnFiles = useMemo(() => createTurnFiles(prefix, threadId), [prefix, threadId]);
  const fileScope = `&${new URLSearchParams(threadId ? { threadId } : { workspaceToken })}`;
  const fileContext = {
    workspace,
    sessionDirectory,
    inheritedDirectories,
    projectOnly,
    turnFiles,
    runningTurnId: running ? activeTurnId : undefined,
    threadId,
    prefix,
    fileScope,
    openFile,
    setPreviewImage,
  };
  const copyResponse = async (item: UiItem) => {
    if (item.type !== "assistant_message") return;
    try {
      await copyText(item.text);
      setCopiedId(item.id);
      window.clearTimeout(copiedTimer.current);
      copiedTimer.current = window.setTimeout(() => setCopiedId(""), 1600);
    } catch {
      setCopiedId("");
    }
  };
  useLayoutEffect(() => {
    setFollowing(true);
    setPreviewImage(null);
    setCopiedId("");
    const element = scroll.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [threadId]);
  useEffect(() => () => window.clearTimeout(copiedTimer.current), []);
  useLayoutEffect(() => {
    const element = scroll.current;
    if (!element || !prependHeight.current) return;
    element.scrollTop += element.scrollHeight - prependHeight.current;
    prependHeight.current = 0;
  }, [items]);
  useEffect(() => {
    if (following)
      scroll.current?.scrollTo({ top: scroll.current.scrollHeight, behavior: "smooth" });
  }, [items, following]);
  useEffect(() => {
    if (scrollRequest === lastScrollRequest.current) return;
    lastScrollRequest.current = scrollRequest;
    newestUser.current?.scrollIntoView({ block: "start", behavior: "smooth" });
  }, [items, scrollRequest]);
  return (
    <div
      className="conversation"
      ref={scroll}
      onScroll={() => {
        const element = scroll.current;
        if (element)
          setFollowing(element.scrollHeight - element.scrollTop - element.clientHeight < 100);
      }}
    >
      <div className="conversation-inner">
        {hasEarlier && (
          <button
            type="button"
            className="load-earlier"
            disabled={loadingEarlier}
            onClick={() => {
              prependHeight.current = scroll.current?.scrollHeight || 0;
              loadEarlier();
            }}
          >
            {loadingEarlier && <LoaderCircle />}
            <span>{loadingEarlier ? "Loading…" : "Show earlier messages"}</span>
          </button>
        )}
        {items.length === 0 && (
          <div className="empty-chat">
            <span className="empty-logo">
              <CodexLogo />
            </span>
            <h1>{emptyCopy?.title ?? "What are we building next?"}</h1>
            <p>
              {emptyCopy?.description ??
                "Describe a task, inspect files, or pair with a domain workbench."}
            </p>
            {emptySuggestions && emptySuggestions.length > 0 && onSelectSuggestion && (
              <div className="empty-suggestions" aria-label="Suggested prompts">
                {emptySuggestions.map((entry) => (
                  <button
                    key={entry.label}
                    type="button"
                    disabled={disabled}
                    onClick={() => onSelectSuggestion(entry.prompt)}
                  >
                    <span>{entry.label}</span>
                    <ArrowUpRight aria-hidden="true" />
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
        {displaySegments.map((segment) =>
          segment.type === "archive" ? (
            <TurnFileArchive
              key={`archive:${threadId}:${segment.turnId}`}
              turnId={segment.turnId}
              paths={segment.paths}
              partial={segment.partial}
              turnFiles={turnFiles}
            />
          ) : segment.type === "activity" ? (
            <ActivityGroup
              items={segment.items}
              active={segment.id === activeActivityId}
              durationMs={segment.turnId ? turnDurations.get(segment.turnId) : undefined}
              startedAt={
                running &&
                !queued &&
                (segment.turnId && activeTurnId
                  ? segment.turnId === activeTurnId
                  : segment.id === activeActivityId)
                  ? turnStartedAt
                  : undefined
              }
              key={`${threadId}:${segment.id}`}
              {...fileContext}
            />
          ) : segment.item.type === "user_message" ? (
            <article
              className="message user"
              key={segment.item.id}
              ref={(element) => {
                if (element && segment.item.id === items.at(-1)?.id) newestUser.current = element;
              }}
            >
              <div className="user-bubble">
                {segment.item.attachments?.length ? (
                  <div className="user-attachments">
                    {segment.item.attachments.map((attachment, index) => {
                      if (attachment.unavailable)
                        return (
                          <div
                            className="user-attachment-file user-attachment-unavailable"
                            key={index}
                          >
                            <span title={attachment.name}>{attachment.name}</span>
                            <small>
                              {projectLabel(
                                "Original could not be verified",
                                "无法核实发送时的原件",
                              )}
                            </small>
                          </div>
                        );
                      const ownerThreadId =
                        (segment.item as Extract<UiItem, { type: "user_message" }>)
                          .attachmentThreadId || threadId;
                      const attachmentUrl =
                        attachment.id && ownerThreadId
                          ? `${prefix}/attachments/${encodeURIComponent(ownerThreadId)}/${encodeURIComponent(attachment.messageId || segment.item.id)}/${encodeURIComponent(attachment.id)}`
                          : "";
                      const image =
                        attachment.data ||
                        (attachment.kind === "image" && attachmentUrl
                          ? `${attachmentUrl}?inline=1`
                          : "");
                      return attachment.kind === "image" && image ? (
                        <div
                          className="user-attachment-file user-attachment-image"
                          key={`${attachment.name}-${index}`}
                        >
                          <button
                            type="button"
                            className="user-attachment-preview"
                            aria-label={`View ${attachment.name}`}
                            onClick={() => setPreviewImage({ src: image, alt: attachment.name })}
                          >
                            <img src={image} alt="" loading="lazy" />
                          </button>
                          <span title={attachment.name}>{attachment.name}</span>
                          {attachmentUrl && (
                            <a
                              className="user-attachment-download"
                              href={attachmentUrl}
                              download={attachment.name}
                              aria-label={`Download ${attachment.name}`}
                            >
                              <Download />
                            </a>
                          )}
                        </div>
                      ) : (
                        <div className="user-attachment-file" key={`${attachment.name}-${index}`}>
                          <FileImage />
                          <span
                            title={`${attachment.name} · ${attachment.mime || "application/octet-stream"}`}
                          >
                            {attachment.name}
                          </span>
                          {attachmentUrl && (
                            <a
                              className="user-attachment-download"
                              href={attachmentUrl}
                              download={attachment.name}
                              aria-label={`Download ${attachment.name}`}
                            >
                              <Download />
                            </a>
                          )}
                        </div>
                      );
                    })}
                  </div>
                ) : null}
                {segment.item.text && <UserMessageText text={segment.item.text} />}
                <MessageTime value={segment.item.timestamp} />
                {segment.item.delivery === "sending" && (
                  <small className="delivery-state" role="status">
                    Sending…
                  </small>
                )}
                {segment.item.delivery === "queued" && (
                  <small className="delivery-state">Waiting in queue</small>
                )}
                {(segment.item.delivery === "failed" || segment.item.delivery === "unknown") && (
                  <div className="delivery-failed">
                    <span>
                      {segment.item.failure ||
                        (segment.item.delivery === "unknown"
                          ? "Delivery unconfirmed; your draft is preserved"
                          : "Message failed")}
                    </span>
                    <button
                      type="button"
                      disabled={running}
                      onClick={() => retry?.(segment.item.id)}
                    >
                      Restore draft
                    </button>
                  </div>
                )}
              </div>
            </article>
          ) : segment.item.type === "assistant_message" ? (
            !segment.item.text && !segment.item.streaming ? null : (
              <article
                className={`message assistant ${segment.item.streaming ? "is-streaming" : ""}`}
                key={segment.item.id}
              >
                <div className="assistant-body">
                  <MarkdownBody
                    text={segment.item.text}
                    turnId={segment.item.turnId}
                    {...fileContext}
                  />
                  {segment.item.streaming && <span className="stream-cursor" />}
                  <MessageTime value={segment.item.timestamp} />
                  {!segment.item.streaming && (
                    <div className="message-actions">
                      <button
                        type="button"
                        className={copiedId === segment.item.id ? "copied" : ""}
                        aria-label={
                          copiedId === segment.item.id ? "Copied response" : "Copy response"
                        }
                        title={copiedId === segment.item.id ? "Copied" : "Copy response"}
                        onClick={() => copyResponse(segment.item)}
                      >
                        {copiedId === segment.item.id ? <Check /> : <Copy />}
                      </button>
                      {branch && segment.item.turnId && branchableItems.has(segment.item.id) && (
                        <button
                          type="button"
                          aria-label="Branch from this response"
                          title="Branch from this response"
                          onClick={() => branch(segment.item.turnId!)}
                        >
                          <GitFork />
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </article>
            )
          ) : segment.item.type === "generated_image" ? (
            <article className="message assistant generated-image" key={segment.item.id}>
              <div className="assistant-media">
                {imagePreview(segment.item.src, segment.item.alt, {
                  ...fileContext,
                  turnId: segment.item.turnId,
                })}
                <MessageTime value={segment.item.timestamp} />
                {branch && segment.item.turnId && branchableItems.has(segment.item.id) && (
                  <div className="message-actions">
                    <button
                      type="button"
                      aria-label="Branch from this response"
                      title="Branch from this response"
                      onClick={() => branch(segment.item.turnId!)}
                    >
                      <GitFork />
                    </button>
                  </div>
                )}
              </div>
            </article>
          ) : segment.item.type === "approval" ? (
            segment.item.status === "pending" ? null : (
              <ApprovalCard key={segment.item.id} item={segment.item} />
            )
          ) : segment.item.type === "question" ? (
            <QuestionCard
              key={`${threadId}:${segment.item.id}`}
              item={segment.item}
              threadId={threadId}
              disabled={disabled}
              respond={(answers, dismiss) =>
                answer(segment.item as Extract<UiItem, { type: "question" }>, answers, dismiss)
              }
            />
          ) : segment.item.type === "plan" ? (
            <PlanCard
              key={segment.item.id}
              item={segment.item}
              disabled={disabled}
              actionable={
                !running &&
                !queued &&
                !blockingQuestion &&
                Boolean(segment.item.ready) &&
                !segment.item.streaming &&
                latestPlan?.id === segment.item.id &&
                items.findIndex((item) => item.id === segment.item.id) > lastUserIndex
              }
              implement={implementPlan}
              revise={revisePlan}
            >
              <MarkdownBody text={segment.item.text} {...fileContext} />
            </PlanCard>
          ) : segment.item.type === "status" ? (
            <StatusLine key={segment.item.id} item={segment.item} projectOnly={projectOnly} />
          ) : segment.item.type === "error" ? (
            <div className="error-card" key={segment.item.id}>
              {segment.item.message}
            </div>
          ) : null,
        )}
        {(showProgress || statusError) && (
          <div className="thinking-live" role="status">
            <LoaderCircle />
            <div>
              <b>
                {statusError
                  ? "Status unknown"
                  : progress.phase === "queued"
                    ? "Queued"
                    : progress.phase === "starting"
                      ? "Starting"
                      : "Working"}
              </b>
              <span>
                {statusError ||
                  (progress.phase === "queued"
                    ? "Waiting for a task slot. You can cancel from the message queue."
                    : progress.phase === "starting"
                      ? "Codex is preparing the turn"
                      : "Waiting for the next update")}
              </span>
            </div>
            {!statusError && progress.phase === "working" && (
              <ActivityDuration startedAt={turnStartedAt} />
            )}
          </div>
        )}
      </div>
      {!following && (
        <button
          type="button"
          className="conversation-to-bottom"
          aria-label="Scroll to latest message"
          title="Scroll to bottom"
          onClick={() => {
            const element = scroll.current;
            if (!element) return;
            element.scrollTo({ top: element.scrollHeight, behavior: "instant" });
            setFollowing(true);
          }}
        >
          <ArrowDown />
        </button>
      )}
      {previewImage && (
        <div
          className="image-lightbox"
          role="dialog"
          aria-label={previewImage.alt || "Image preview"}
          onMouseDown={(event) => event.target === event.currentTarget && setPreviewImage(null)}
        >
          <button
            type="button"
            aria-label="Close image preview"
            onClick={() => setPreviewImage(null)}
          >
            <X />
          </button>
          <img src={previewImage.src} alt={previewImage.alt} />
        </div>
      )}
    </div>
  );
}
