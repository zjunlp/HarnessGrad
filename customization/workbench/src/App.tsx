import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import {
  Bell,
  Bot,
  FolderOpen,
  GitCompareArrows,
  Menu,
  Moon,
  PanelLeftOpen,
  PanelRightOpen,
  Settings2,
  Sun,
  X,
} from "lucide-react";
import {
  Composer,
  type ComposerAttachment,
  type ComposerHandle,
  type PermissionPreset,
} from "./components/Composer";
import { ApprovalDialog } from "./components/ApprovalDialog";
import { Conversation } from "./components/Conversation";
import { DiffDrawer } from "./components/DiffDrawer";
import { AgentsDrawer } from "./components/AgentsDrawer";
import { FileDrawer } from "./components/FileDrawer";
import { Sidebar } from "./components/Sidebar";
import {
  SettingsDrawer,
  type CompactionStatus,
  type ResourceUsage,
  type ThreadUsage,
} from "./components/SettingsDrawer";
import { WorkspacePicker } from "./components/WorkspacePicker";
import { demoItems, demoThreads, demoQuestionItems, demoPlanItems } from "./demo";
import { useApiTransport } from "./hooks/useApiTransport";
import { useMobileViewport } from "./hooks/useMobileViewport";
import { minWorkbenchWidth, useSidebarResize } from "./hooks/useSidebarResize";
import { useTaskNotifications } from "./hooks/useTaskNotifications";
import { useTheme } from "./hooks/useTheme";
import { mergeThreadList, mergeThreadSummary, sidebarThreads } from "./thread-list";
import { getBranchableResponseIds, threadIsRunning } from "./thread-status";
import { readOutgoing, writeOutgoing, type OutgoingSubmission } from "./outgoing-store";
import { defaultUploadLimits } from "../server/upload-limits";
import { WORKBENCH_OVERLAY_QUERY, WorkbenchSidebar } from "./workbench/WorkbenchSidebar";
import { useWorkbench } from "./workbench/useWorkbench";
import {
  projectWelcome,
  projectDisconnected,
  projectLabel,
  webLabel,
  type Delivery,
} from "./delivery";
import type { WorkbenchBinding } from "./workbench/WorkbenchFrame";
import { isAppWorkbench } from "../server/workbench/manifest";
import type {
  CollaborationMode,
  ApprovalDecision,
  FileEntry,
  FileScope,
  ModelOption,
  PendingInteraction,
  QuestionAnswers,
  Thread,
  UiItem,
} from "./types";

const launchParams = new URLSearchParams(location.search);
const demoScenario = launchParams.get("demo");
const requestedWorkbench = launchParams.get("workbench");
const minWorkbenchChatWidth = 400;
const workbenchLaunch =
  requestedWorkbench === "ocean" || demoScenario === "workbench"
    ? "coastal-observatory"
    : requestedWorkbench && /^[a-z0-9@.-]{1,105}$/.test(requestedWorkbench)
      ? requestedWorkbench
      : undefined;
const demo = launchParams.has("demo") && !workbenchLaunch;
const initialDemoItems =
  demoScenario === "questions"
    ? demoQuestionItems
    : demoScenario === "plan"
      ? demoPlanItems
      : demoItems;
const initialDemoThreads = demoThreads;
const initialFile = new URLSearchParams(location.search).get("file") || "";
const initialFileScope: FileScope =
  new URLSearchParams(location.search).get("scope") === "thread" ? "thread" : "workspace";
const initialSession = new URLSearchParams(location.search).get("session") || "";
const initialInteraction = new URLSearchParams(location.search).get("interaction") || "";
const browserBasePath = location.pathname.replace(/\/$/, "") || "/";
const updateSessionUrl = (id?: string) => {
  const url = new URL(location.href);
  if (url.searchParams.get("session") !== (id || null)) url.searchParams.delete("interaction");
  if (id) url.searchParams.set("session", id);
  else url.searchParams.delete("session");
  history.replaceState(null, "", url);
};
const demoModels: ModelOption[] = [
  {
    id: "gpt-5.6-sol",
    model: "gpt-5.6-sol",
    displayName: "GPT-5.6-Sol",
    description: "Frontier coding model for complex, long-running work",
    isDefault: true,
    defaultReasoningEffort: "medium",
    supportedReasoningEfforts: ["low", "medium", "high", "xhigh"].map((reasoningEffort) => ({
      reasoningEffort,
      description: `${reasoningEffort} reasoning`,
    })),
  },
  {
    id: "gpt-5.6-terra",
    model: "gpt-5.6-terra",
    displayName: "GPT-5.6-Terra",
    description: "Fast, balanced model for everyday coding",
    isDefault: false,
    defaultReasoningEffort: "medium",
    supportedReasoningEfforts: ["low", "medium", "high"].map((reasoningEffort) => ({
      reasoningEffort,
      description: `${reasoningEffort} reasoning`,
    })),
  },
];
const mergeItems = (current: UiItem[], incoming: UiItem[]) => {
  const next = [...current];
  const positions = new Map(next.map((item, index) => [item.id, index]));
  for (const item of incoming) {
    const index = positions.get(item.id) ?? -1;
    if (index < 0) {
      positions.set(item.id, next.length);
      next.push(item);
    } else if (
      item.type === "assistant_message" &&
      next[index].type === "assistant_message" &&
      item.streaming
    )
      next[index] = {
        ...next[index],
        ...item,
        text: item.delta ? (next[index].text + item.text).slice(-262144) : item.text,
      };
    else if (item.type === "plan" && next[index].type === "plan" && item.streaming)
      next[index] = {
        ...next[index],
        ...item,
        text: item.delta ? (next[index].text + item.text).slice(-262144) : item.text,
      };
    else if (
      item.type === "thinking" &&
      next[index].type === "thinking" &&
      item.status === "running"
    )
      next[index] = {
        ...item,
        text: item.delta ? (next[index].text + item.text).slice(-262144) : item.text,
      };
    else if (
      item.type === "command" &&
      next[index].type === "command" &&
      item.status === "running" &&
      !item.command
    )
      next[index] = { ...next[index], output: (next[index].output + item.output).slice(-65536) };
    else next[index] = { ...next[index], ...item } as UiItem;
  }
  return next;
};
type UserItem = Extract<UiItem, { type: "user_message" }>;
const updateSentItem = (
  items: UiItem[],
  id: string,
  patch: Partial<UserItem>,
  fallback?: UserItem,
): UiItem[] => {
  const index = items.findIndex((item) => item.id === id);
  const existing = items[index];
  const current = existing?.type === "user_message" ? existing : fallback;
  if (!current) return items;
  const next: UserItem = { ...current, ...patch, delivery: "sent", failure: undefined };
  if (existing?.turnId) return items.map((item) => (item.id === id ? next : item));
  const remaining = items.filter((item) => item.id !== id);
  const start = next.turnId ? remaining.findIndex((item) => item.turnId === next.turnId) : -1;
  if (start < 0) return [...remaining, next];
  return [...remaining.slice(0, start), next, ...remaining.slice(start)];
};
const diffFromItems = (value: UiItem[]) =>
  value
    .filter(
      (item): item is Extract<UiItem, { type: "file_change" }> =>
        item.type === "file_change" && Boolean(item.diff),
    )
    .map((item) =>
      /^(diff --git|--- )/m.test(item.diff || "")
        ? item.diff
        : `diff --git a/${item.path} b/${item.path}\n--- a/${item.path}\n+++ b/${item.path}\n${item.diff}`,
    )
    .join("\n");
const displayAttachment = (item: ComposerAttachment) => ({
  id: item.id,
  name: item.name,
  mime: item.mime,
  kind: item.kind,
  size: item.size,
  data: item.kind === "image" ? item.data : undefined,
});
const outgoingItem = (prompt: OutgoingSubmission): UiItem => ({
  type: "user_message",
  id: prompt.id,
  text: prompt.text,
  attachments: prompt.attachments.map(displayAttachment),
  timestamp: prompt.timestamp,
  delivery: prompt.state,
  ...(prompt.state === "unknown"
    ? {
        failure:
          "Delivery is unconfirmed. Your draft is preserved; checking the server automatically.",
      }
    : {}),
});
const lastTurnIndex = (value: UiItem[], turnId: string) => {
  for (let index = value.length - 1; index >= 0; index--)
    if (value[index].turnId === turnId) return index;
  return -1;
};
const editDiff = (path: string, before: string, after: string) => {
  if (before.length + after.length > 512 * 1024)
    return `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n Large edit saved. Open the file to inspect its contents.`;
  const oldLines = before.split("\n");
  const newLines = after.split("\n");
  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  )
    prefix++;
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  )
    suffix++;
  const contextStart = Math.max(0, prefix - 2);
  const oldEnd = oldLines.length - suffix;
  const newEnd = newLines.length - suffix;
  const contextEnd = Math.min(oldLines.length, oldEnd + 2);
  const lines = [
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -${contextStart + 1},${contextEnd - contextStart} +${contextStart + 1},${newEnd + (contextEnd - oldEnd) - contextStart} @@`,
  ];
  lines.push(
    ...oldLines.slice(contextStart, prefix).map((line) => ` ${line}`),
    ...oldLines.slice(prefix, oldEnd).map((line) => `-${line}`),
    ...newLines.slice(prefix, newEnd).map((line) => `+${line}`),
    ...oldLines.slice(oldEnd, contextEnd).map((line) => ` ${line}`),
  );
  return lines.join("\n");
};

export function App() {
  useMobileViewport();
  const [threads, setThreads] = useState<Thread[]>(demo ? initialDemoThreads : []);
  const threadsRef = useRef(threads);
  threadsRef.current = threads;
  const [meta, setMeta] = useState({
    bootstrap: demo,
    delivery: undefined as Delivery | undefined,
    workspace: demo ? "/home/demo/project" : "",
    workspaceBase: demo ? "/" : "",
    workspaceStart: demo ? "/home/demo" : "",
    workspaceToken: "",
    workspaceSelected: demo,
    sessionFileThreads: [] as string[],
    sessionFilesRoot: demo ? "/home/demo/.codex/web-ui" : "",
    basePath: demo ? browserBasePath : "/",
    codexStatus: demo ? "ready" : "starting",
    codexVersion: "Codex",
    uploadLimits: defaultUploadLimits,
  });
  const metaRef = useRef(meta);
  metaRef.current = meta;
  const { delivery } = meta;
  const label = delivery ? projectLabel : webLabel;
  // The delivery URL contains a temporary access token. Wait for bootstrap
  // before using any browser storage keyed by the server path.
  const standalone = meta.bootstrap && !delivery;
  const sidebarEnabled = standalone || !!delivery?.sidebar;
  const notifications = useTaskNotifications(demo, standalone ? location.pathname : "project");
  useEffect(() => {
    if (delivery) {
      const ref = delivery.runRef ? `#${delivery.runRef} · ` : "";
      document.title = `${ref}${delivery.components[0] || projectLabel("Custom Codex", "定制 Codex")} · ${projectLabel("Project chat", "项目会话")}`;
      document.documentElement.lang = projectLabel("en", "zh-CN");
    }
  }, [delivery]);
  const { theme, changeTheme } = useTheme();
  const { notifyTaskComplete, notifyInteraction } = notifications;
  const [notificationPromptDismissed, setNotificationPromptDismissed] = useState(false);
  const [boot, setBoot] = useState({
    active: !demo,
    stage: "Connecting to local server",
    error: "",
  });
  const [archivedThreads, setArchivedThreads] = useState<Thread[]>([]);
  const [threadCursors, setThreadCursors] = useState<{
    recent: string | null;
    archived: string | null;
  }>({ recent: null, archived: null });
  const threadListPaginated = useRef({ recent: false, archived: false });
  const threadListLoading = useRef(new Set<"recent" | "archived">());
  const [active, setActive] = useState<Thread | null>(demo ? initialDemoThreads[0] : null);
  const readOnly = Boolean(delivery && active?.deliveryReadOnly);
  const activeRef = useRef(active);
  activeRef.current = active;
  const [items, setItems] = useState<UiItem[]>(demo ? initialDemoItems : []);
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const [pendingInteractions, setPendingInteractions] = useState<PendingInteraction[]>([]);
  const pendingInteractionsRef = useRef<PendingInteraction[]>([]);
  const commitInteractions = useCallback((value: PendingInteraction[]) => {
    pendingInteractionsRef.current = value;
    setPendingInteractions(value);
  }, []);
  const previousNotificationStatus = useRef(notifications.status);
  const [reviewingApproval, setReviewingApproval] = useState<{
    threadId: string;
    id: string;
  } | null>(null);
  const seenApprovals = useRef(new Set<string>());
  const interactionToOpen = useRef(
    initialSession && initialInteraction
      ? { threadId: initialSession, id: initialInteraction }
      : null,
  );
  const preserveInitialFile = useRef(Boolean(initialSession && initialFile));
  const [notificationTarget, setNotificationTarget] = useState<{
    threadId: string;
    interactionId: string;
  } | null>(null);
  const [notificationRetry, setNotificationRetry] = useState(0);
  const closeApproval = useCallback(() => setReviewingApproval(null), []);
  const [messageHistory, setMessageHistory] = useState<{
    cursor: string | null;
    hasEarlier: boolean;
    loading: boolean;
  }>({ cursor: null, hasEarlier: false, loading: false });
  const [diff, setDiff] = useState(demo ? diffFromItems(initialDemoItems) : "");
  const [models, setModels] = useState<ModelOption[]>(demo ? demoModels : []);
  const modelsRef = useRef(models);
  modelsRef.current = models;
  const [model, setModel] = useState(demo ? demoModels[0].model : "");
  const [effort, setEffort] = useState(demo ? demoModels[0].defaultReasoningEffort : "");
  const [defaultModel, setDefaultModel] = useState(demo ? demoModels[0].model : "");
  const [defaultEffort, setDefaultEffort] = useState(
    demo ? demoModels[0].defaultReasoningEffort : "",
  );
  const [mode, setMode] = useState<CollaborationMode>(demoScenario === "plan" ? "plan" : "default");
  const [permission, setPermission] = useState<PermissionPreset>("ask");
  const permissionRevision = useRef(-1);
  const permissionSavingRef = useRef(false);
  const [permissionSaving, setPermissionSaving] = useState(false);
  const [permissionError, setPermissionError] = useState("");
  const [running, setRunning] = useState(false);
  const [sending, setSending] = useState(false);
  const [turnId, setTurnId] = useState<string>();
  const [queued, setQueued] = useState(false);
  const submitting = useRef(false);
  const outgoing = useRef(new Map<string, OutgoingSubmission>());
  const [submissionReceipts, setSubmissionReceipts] = useState(new Map<string, boolean>());
  const touchedOutgoing = useRef(new Set<string>());
  const [recoveryVersion, setRecoveryVersion] = useState(0);
  const [recoveryError, setRecoveryError] = useState("");
  const [turnStatusError, setTurnStatusError] = useState("");
  const lastTurnActivity = useRef(new Map<string, number>());
  const liveTurn = useRef<{ threadId: string; turnId?: string; running: boolean }>({
    threadId: "",
    running: false,
  });
  const latestSubmissions = useRef(new Map<string, string>());
  const queueVersions = useRef(new Map<string, { instance: string; version: number }>());
  const reconciledTurns = useRef(new Set<string>());
  const saveOutgoing = useCallback((prompt: OutgoingSubmission) => {
    touchedOutgoing.current.add(prompt.id);
    outgoing.current.set(prompt.id, prompt);
    if (!demo && !metaRef.current.delivery)
      void writeOutgoing(prompt).catch(() =>
        setRecoveryError(
          "The recovery copy could not be saved. Keep this tab open until delivery is confirmed.",
        ),
      );
  }, []);
  const forgetOutgoing = useCallback((id: string) => {
    touchedOutgoing.current.add(id);
    outgoing.current.delete(id);
    if (!demo && !metaRef.current.delivery)
      void writeOutgoing(id).catch(() =>
        setRecoveryError("The saved recovery copy could not be updated."),
      );
  }, []);
  const recordReceipt = useCallback((id: string, accepted: boolean) => {
    if (!id) return;
    touchedOutgoing.current.add(id);
    setSubmissionReceipts((old) => {
      if (old.get(id) === accepted) return old;
      const next = new Map(old).set(id, accepted);
      while (next.size > 128) next.delete(next.keys().next().value!);
      return next;
    });
  }, []);
  const lastAttempt = useRef<{ signature: string; id: string } | null>(null);
  const [restoreDraft, setRestoreDraft] = useState<{
    id: string;
    threadId: string;
    text: string;
    attachments: ComposerAttachment[];
    submissionId?: string;
    preserveCurrent?: boolean;
  } | null>(null);
  const [scrollRequest, setScrollRequest] = useState(0);
  const [sidebar, setSidebar] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(Boolean(workbenchLaunch));
  const [workbenchRequested, setWorkbenchOpen] = useState<boolean | undefined>(
    workbenchLaunch ? true : undefined,
  );
  const workbenchOpen = sidebarEnabled && (workbenchRequested ?? !!delivery?.sidebar);
  const [workbenchExpanded, setWorkbenchExpanded] = useState(Boolean(workbenchLaunch));
  const sidebarResize = useSidebarResize(
    "left",
    workbenchOpen ? minWorkbenchChatWidth + minWorkbenchWidth : undefined,
  );
  const workbenchResize = useSidebarResize(
    "right",
    (sidebarCollapsed ? 0 : sidebarResize.width) + minWorkbenchChatWidth,
    workbenchExpanded,
    () => setWorkbenchExpanded(false),
  );
  const workbenchButton = useRef<HTMLButtonElement>(null);
  const workbenchBinding = useRef<WorkbenchBinding | null>(null);
  const composer = useRef<ComposerHandle>(null);
  const closeWorkbench = () => {
    setWorkbenchOpen(false);
    workbenchButton.current?.focus();
  };
  const [files, setFiles] = useState(false);
  const [fileTarget, setFileTarget] = useState(initialFile);
  const [settings, setSettings] = useState(false);
  const [changes, setChanges] = useState(false);
  const [agentsThread, setAgentsThread] = useState("");
  useEffect(() => setAgentsThread(""), [active?.id]);
  const [pickerOpen, setWorkspacePicker] = useState(false);
  const workspacePicker = standalone && pickerOpen;
  const [workspaceSelecting, setWorkspaceSelecting] = useState(false);
  const workspaceSelectingRef = useRef(false);
  const onWorkspaceSelectingChange = useCallback((selecting: boolean) => {
    workspaceSelectingRef.current = selecting;
    setWorkspaceSelecting(selecting);
  }, []);
  const [workspaceNotice, setWorkspaceNotice] = useState("");
  const [fileScope, setFileScope] = useState<FileScope>(
    initialFile ? initialFileScope : "workspace",
  );
  const draftKey = active?.id
    ? `thread:${active.id}`
    : `workspace:${meta.workspaceSelected ? meta.workspace : "unselected"}`;
  const workbench = useWorkbench({
    enabled: sidebarEnabled,
    open: workbenchOpen,
    basePath: browserBasePath,
    scope: draftKey,
    launch: delivery?.sidebar ?? workbenchLaunch,
    ephemeral: !!delivery,
    sending,
  });
  const [resources, setResources] = useState<ResourceUsage | null>(
    demo
      ? {
          rss: 74e6,
          heapUsed: 19e6,
          heapTotal: 34e6,
          heapLimit: 268e6,
          external: 3e6,
          codexRss: 103e6,
          totalRss: 177e6,
          uptime: 8240,
          clients: 1,
        }
      : null,
  );
  const [account, setAccount] = useState<any>(
    demo
      ? {
          usage: {
            summary: {
              lifetimeTokens: 1824500,
              peakDailyTokens: 64200,
              longestRunningTurnSec: 481,
              currentStreakDays: 9,
            },
          },
          rateLimits: {
            rateLimits: {
              limitId: "codex",
              primary: {
                usedPercent: 34,
                windowDurationMins: 300,
                resetsAt: Date.now() / 1000 + 7200,
              },
              secondary: {
                usedPercent: 61,
                windowDurationMins: 10080,
                resetsAt: Date.now() / 1000 + 172800,
              },
            },
          },
        }
      : null,
  );
  const [threadUsage, setThreadUsage] = useState<ThreadUsage | null>(
    demo
      ? {
          total: {
            totalTokens: 48210,
            inputTokens: 42000,
            cachedInputTokens: 31000,
            outputTokens: 6210,
            reasoningOutputTokens: 2400,
          },
          last: {
            totalTokens: 13800,
            inputTokens: 11200,
            cachedInputTokens: 8300,
            outputTokens: 2600,
            reasoningOutputTokens: 980,
          },
          modelContextWindow: 114688,
        }
      : null,
  );
  const [compaction, setCompaction] = useState<CompactionStatus>(
    demo ? { status: "completed", at: Date.now() - 3600000 } : null,
  );
  const pending = useRef(new Map<string, (value: any) => void>());
  const sessionToResume = useRef(initialSession);
  const sessionLoadingRef = useRef("");
  const sessionLoadingStarted = useRef(0);
  const [sessionLoading, setSessionLoading] = useState<{
    id: string;
    label: string;
    silent: boolean;
  } | null>(null);
  const beginSessionLoading = useCallback((id: string, label: string, silent = false) => {
    if (sessionLoadingRef.current) return false;
    sessionLoadingRef.current = id;
    sessionLoadingStarted.current = performance.now();
    setSessionLoading({ id, label, silent });
    return true;
  }, []);
  const finishSessionLoading = useCallback((id?: string) => {
    const expected = sessionLoadingRef.current;
    if (!expected || (id && expected !== id)) return;
    const clear = () => {
      if (sessionLoadingRef.current !== expected) return;
      sessionLoadingRef.current = "";
      setSessionLoading(null);
    };
    const delay = Math.max(0, 280 - (performance.now() - sessionLoadingStarted.current));
    delay ? window.setTimeout(clear, delay) : clear();
  }, []);

  const notifyPendingInteraction = useCallback(
    (item: PendingInteraction) => {
      queueMicrotask(() => {
        if (
          !pendingInteractionsRef.current.some(
            (entry) =>
              entry.threadId === item.threadId && entry.id === item.id && entry.type === item.type,
          )
        )
          return;
        const thread = threadsRef.current.find((entry) => entry.id === item.threadId);
        notifyInteraction(item.threadId, item.id, item.type, thread?.name || thread?.preview || "");
      });
    },
    [notifyInteraction],
  );

  const syncInteractions = useCallback(
    (snapshot: PendingInteraction[]) => {
      const newlyPending = snapshot.filter(
        (item) =>
          !pendingInteractionsRef.current.some(
            (old) => old.threadId === item.threadId && old.id === item.id && old.type === item.type,
          ),
      );
      commitInteractions(snapshot);
      for (const item of newlyPending) notifyPendingInteraction(item);
    },
    [commitInteractions, notifyPendingInteraction],
  );

  const updateInteractions = useCallback(
    (threadId: string, incoming: UiItem[]) => {
      const interactions = incoming.filter(
        (item): item is Extract<UiItem, { type: "question" | "approval" }> =>
          item.type === "question" || item.type === "approval",
      );
      if (!interactions.length) return;
      let next = pendingInteractionsRef.current;
      for (const item of interactions) {
        next = next.filter((entry) => entry.threadId !== threadId || entry.id !== item.id);
        if (item.status === "pending") next = [...next, { threadId, id: item.id, type: item.type }];
      }
      commitInteractions(next);
      for (const item of interactions)
        if (item.status === "pending")
          notifyPendingInteraction({ threadId, id: item.id, type: item.type });
    },
    [commitInteractions, notifyPendingInteraction],
  );

  const onMessage = useCallback(
    (message: any) => {
      if (
        message.threadId &&
        ["event", "items", "turn.accepted", "turn.queued", "turn.failed"].includes(message.type)
      ) {
        lastTurnActivity.current.set(message.threadId, Date.now());
        while (lastTurnActivity.current.size > 256)
          lastTurnActivity.current.delete(lastTurnActivity.current.keys().next().value!);
        if (message.threadId === activeRef.current?.id) setTurnStatusError("");
      }
      const supersededSubmission =
        message.messageId &&
        latestSubmissions.current.has(message.threadId) &&
        latestSubmissions.current.get(message.threadId) !== message.messageId;
      const queueState = message.queueState;
      const queueThreadId = message.threadId || message.thread?.id;
      if (queueState && queueThreadId) {
        const previous = queueVersions.current.get(queueThreadId);
        if (
          !previous ||
          previous.instance !== queueState.instance ||
          previous.version < queueState.version
        ) {
          queueVersions.current.delete(queueThreadId);
          queueVersions.current.set(queueThreadId, queueState);
          while (queueVersions.current.size > 256)
            queueVersions.current.delete(queueVersions.current.keys().next().value!);
          const running = Boolean(queueState.running);
          const waiting = queueState.waiting > 0;
          const update = (thread: Thread) =>
            thread.id === queueThreadId
              ? { ...thread, queued: waiting, status: { type: running ? "active" : "idle" } }
              : thread;
          setThreads((old) => old.map(update));
          setArchivedThreads((old) => old.map(update));
          if (queueThreadId === activeRef.current?.id) {
            setRunning(running || waiting);
            setQueued(!running && waiting);
            setTurnId(queueState.turnId);
            liveTurn.current = {
              threadId: queueThreadId,
              turnId: queueState.turnId,
              running: running || waiting,
            };
          }
        }
      }
      if (["event", "items"].includes(message.type) && Array.isArray(message.items)) {
        message = {
          ...message,
          items: message.items.map((item: UiItem) => {
            if (item.type !== "user_message" || item.delivery || !outgoing.current.has(item.id))
              return item;
            recordReceipt(item.id, true);
            forgetOutgoing(item.id);
            return { ...item, delivery: "sent", failure: undefined };
          }),
        };
      }
      if (message.settings) {
        const { permission: nextPermission, revision } = message.settings;
        if (
          ["ask", "full", "read-only", "config"].includes(nextPermission) &&
          Number.isSafeInteger(revision) &&
          revision >= permissionRevision.current
        ) {
          permissionRevision.current = revision;
          setPermission(nextPermission);
        }
      }
      if (message.requestId && pending.current.has(message.requestId)) {
        pending.current.get(message.requestId)?.(message);
        pending.current.delete(message.requestId);
        return;
      }
      if (
        message.threadId &&
        Array.isArray(message.items) &&
        ["items", "event"].includes(message.type)
      )
        updateInteractions(message.threadId, message.items);
      if (message.type === "events.reset") {
        if (
          activeRef.current &&
          beginSessionLoading(activeRef.current.id, "Reconnecting session", true)
        ) {
          void sendRef.current({ type: "thread.resume", threadId: activeRef.current.id });
        }
        return;
      }
      if (message.type === "interactions.snapshot") {
        syncInteractions(message.interactions || []);
      } else if (message.type === "status") {
        const previous = metaRef.current.codexStatus;
        if (message.bootstrap && message.delivery && !metaRef.current.bootstrap)
          setSidebarCollapsed(false);
        setMeta((old) => ({
          ...old,
          ...(message.bootstrap && !old.workspaceSelected && !activeRef.current ? message : {}),
          ...(message.bootstrap && { bootstrap: true, delivery: message.delivery }),
          ...(message.bootstrap &&
          !activeRef.current &&
          old.workspaceSelected &&
          old.workspace === message.workspace &&
          message.workspaceToken
            ? {
                workspaceToken: message.workspaceToken,
                workspaceBase: message.workspaceBase,
                workspaceStart: message.workspaceStart,
              }
            : {}),
          codexStatus: message.codexStatus,
          codexVersion: message.codexVersion || old.codexVersion,
          uploadLimits: message.uploadLimits ?? old.uploadLimits,
          runtime: message.runtime,
        }));
        if (["stopped", "error"].includes(message.codexStatus)) {
          setBoot((old) =>
            message.codexStatus === "stopped" && old.active && old.stage === "Starting Codex"
              ? old
              : {
                  active: false,
                  stage: "Codex unavailable",
                  error:
                    message.runtime?.lastError ||
                    (message.codexStatus === "stopped"
                      ? "Codex is stopped. Start it to continue."
                      : "Codex exited unexpectedly. Restart it to continue."),
                },
          );
          commitInteractions([]);
          const stopped = (old: Thread[]) =>
            old.map((thread) => ({ ...thread, queued: false, status: { type: "idle" } }));
          setThreads(stopped);
          setArchivedThreads(stopped);
          setRunning(false);
          setQueued(false);
          setTurnId(undefined);
          submitting.current = false;
          setItems((old) =>
            old.map((item) =>
              item.type === "assistant_message"
                ? { ...item, streaming: false }
                : item.type === "question" && item.status === "pending"
                  ? { ...item, status: "expired" }
                  : item.type === "approval" && item.status === "pending"
                    ? { ...item, status: "expired" }
                    : item.type === "plan"
                      ? { ...item, streaming: false, ready: false }
                      : item.type === "thinking"
                        ? { ...item, status: "done" }
                        : item.type === "command" && item.status === "running"
                          ? { ...item, status: "error" }
                          : item,
            ),
          );
        }
        if (message.codexStatus === "ready") setBoot({ active: false, stage: "Ready", error: "" });
        if (
          message.codexStatus === "ready" &&
          ["stopped", "error"].includes(previous) &&
          activeRef.current &&
          beginSessionLoading(activeRef.current.id, "Reconnecting session", true)
        )
          void sendRef.current({ type: "thread.resume", threadId: activeRef.current.id });
      } else if (message.type === "bootstrap.stage")
        setBoot((old) => ({
          ...old,
          stage: message.stage === "starting" ? "Starting Codex" : message.stage,
          error: message.error || "",
        }));
      else if (message.type === "bootstrap.ready")
        setBoot({ active: false, stage: "Ready", error: "" });
      else if (message.type === "bootstrap.error")
        setBoot({
          active: false,
          stage: "Codex failed to start",
          error: message.message || "Unknown startup error",
        });
      else if (message.type === "threads") {
        const merge = (old: Thread[]) =>
          mergeThreadList(
            old,
            message.threads,
            message.refresh ? "refresh" : message.append ? "append" : "replace",
          );
        const current = message.threads.find(
          (thread: Thread) => thread.id === activeRef.current?.id,
        );
        if (current)
          setActive((old) => (old?.id === current.id ? mergeThreadSummary(old, current) : old));
        if (current?.status && !submitting.current) {
          const isRunning = threadIsRunning(current);
          setRunning(isRunning);
          setQueued(Boolean(current.queued) && current.status.type !== "active");
          if (!isRunning) setTurnId(undefined);
        }
        const view = message.archived ? "archived" : "recent";
        if (message.archived) setArchivedThreads(merge);
        else setThreads(merge);
        // A head refresh must not rewind the cursor past pages already loaded.
        if (!message.refresh || !threadListPaginated.current[view])
          setThreadCursors((old) => ({ ...old, [view]: message.nextCursor || null }));
        if (!message.refresh) threadListPaginated.current[view] = Boolean(message.append);
      } else if (message.type === "models") {
        setModels(message.models);
        const configured = message.models.find(
          (item: ModelOption) =>
            item.model === message.defaultModel || item.id === message.defaultModel,
        );
        const preferred = configured || message.models.find((item: ModelOption) => item.isDefault);
        const nextModel = message.defaultModel || preferred?.model || "";
        const nextEffort =
          message.defaultEffort ||
          configured?.defaultReasoningEffort ||
          preferred?.defaultReasoningEffort ||
          "";
        setDefaultModel(nextModel);
        setDefaultEffort(nextEffort);
        if (!activeRef.current) {
          setModel(nextModel);
          setEffort(nextEffort);
        }
      } else if (message.type === "thread.active") {
        if (message.pendingInteractions) syncInteractions(message.pendingInteractions);
        const thread = mergeThreadSummary(
          activeRef.current?.id === message.thread.id ? activeRef.current : undefined,
          message.thread,
        );
        let nextItems: UiItem[] = message.workspace?.error
          ? [
              {
                type: "error",
                id: `workspace-error:${thread.id}`,
                message: `This session's workspace is unavailable: ${message.workspace.error}. Check that the folder exists and the service account can access it.`,
              },
              ...(message.items || []),
            ]
          : message.items || [];
        for (const prompt of outgoing.current.values()) {
          if (prompt.threadId !== thread.id) continue;
          const saved = nextItems.find(
            (item) => item.id === prompt.id && item.type === "user_message",
          );
          if (
            saved &&
            saved.type === "user_message" &&
            (!saved.delivery || saved.delivery === "sent")
          ) {
            recordReceipt(prompt.id, true);
            forgetOutgoing(prompt.id);
          } else if (saved?.type === "user_message" && saved.delivery === "queued") {
            recordReceipt(prompt.id, true);
            saveOutgoing({ ...prompt, state: "queued" });
          } else if (!saved) nextItems = mergeItems(nextItems, [outgoingItem(prompt)]);
        }
        setMode(message.collaborationMode === "plan" ? "plan" : "default");
        const initialFileForThread = preserveInitialFile.current && thread.id === initialSession;
        preserveInitialFile.current = false;
        if (
          activeRef.current?.id !== thread.id &&
          message.action !== "thread.create" &&
          !initialFileForThread
        ) {
          setFiles(false);
          setFileTarget("");
          const fileUrl = new URL(location.href);
          fileUrl.searchParams.delete("file");
          fileUrl.searchParams.delete("scope");
          history.replaceState(null, "", fileUrl);
        }
        activeRef.current = thread;
        finishSessionLoading();
        if (message.workspace) setMeta((old) => ({ ...old, ...message.workspace }));
        setActive(thread);
        updateSessionUrl(thread.id);
        setItems(nextItems);
        setMessageHistory({
          cursor: message.historyCursor || null,
          hasEarlier: Boolean(message.hasEarlier),
          loading: false,
        });
        setDiff(diffFromItems(nextItems));
        setThreadUsage(null);
        setCompaction(message.compaction || null);
        setQueued(Boolean(message.queued));
        setRunning(
          Boolean(
            message.queued ||
            message.unconfirmed ||
            (typeof message.running === "boolean" ? message.running : threadIsRunning(thread)),
          ),
        );
        setTurnId(message.turnId);
        liveTurn.current = {
          threadId: thread.id,
          turnId: message.turnId,
          running: Boolean(message.running || message.queued || message.unconfirmed),
        };
        setTurnStatusError(
          message.unconfirmed ? "Task status is unknown. Checking with Codex automatically." : "",
        );
        const status =
          typeof message.running === "boolean"
            ? { type: message.running ? "active" : "idle" }
            : message.thread.status;
        setThreads((old) =>
          old.map((entry) =>
            entry.id === thread.id ? { ...mergeThreadSummary(entry, thread), status } : entry,
          ),
        );
        setArchivedThreads((old) =>
          old.map((entry) =>
            entry.id === thread.id ? { ...mergeThreadSummary(entry, thread), status } : entry,
          ),
        );
        // The first turn applies the selections made before creating the thread.
        if (message.action !== "thread.create") {
          if (message.model) setModel(message.model);
          setEffort(message.effort || "");
        }
      } else if (message.type === "history.items" && message.threadId === activeRef.current?.id) {
        setItems((old) => [
          ...message.items.filter((next: UiItem) => !old.some((item) => item.id === next.id)),
          ...old,
        ]);
        setMessageHistory({
          cursor: message.historyCursor || null,
          hasEarlier: Boolean(message.hasEarlier),
          loading: false,
        });
      } else if (message.type === "thread.changed") {
        const update = (old: Thread[]) => mergeThreadList(old, [message.thread], "refresh");
        if (message.archived) setArchivedThreads(update);
        else setThreads(update);
        setActive((old) =>
          old?.id === message.thread.id ? mergeThreadSummary(old, message.thread) : old,
        );
      } else if (message.type === "thread.mutated") {
        if (message.action === "delete")
          for (const prompt of outgoing.current.values())
            if (prompt.threadId === message.threadId) forgetOutgoing(prompt.id);
        if (message.action === "delete")
          commitInteractions(
            pendingInteractionsRef.current.filter((entry) => entry.threadId !== message.threadId),
          );
        const thread =
          message.thread || threadsRef.current.find((entry) => entry.id === message.threadId);
        setThreads((old) =>
          message.action === "unarchive" && thread
            ? mergeThreadList(old, [thread], "refresh")
            : old.filter((entry) => entry.id !== message.threadId),
        );
        setArchivedThreads((old) =>
          message.action === "archive" && thread
            ? mergeThreadList(old, [thread], "refresh")
            : old.filter((entry) => entry.id !== message.threadId),
        );
        if (activeRef.current?.id === message.threadId && message.action !== "unarchive") {
          setFiles(false);
          setFileTarget("");
          setFileScope("workspace");
          const fileUrl = new URL(location.href);
          fileUrl.searchParams.delete("file");
          fileUrl.searchParams.delete("scope");
          history.replaceState(null, "", fileUrl);
          activeRef.current = null;
          setRunning(false);
          setQueued(false);
          setTurnId(undefined);
          setActive(null);
          updateSessionUrl();
          setItems([]);
          setMessageHistory({ cursor: null, hasEarlier: false, loading: false });
          setDiff("");
          setThreadUsage(null);
          setCompaction(null);
        }
        if (!thread && message.action !== "delete")
          void sendRef.current({
            type: "thread.list",
            archived: message.action === "archive",
            refresh: true,
          });
      } else if (message.type === "items") {
        if (message.threadId === activeRef.current?.id)
          setItems((old) => mergeItems(old, message.items));
      } else if (message.type === "event") {
        if (
          message.threadId === liveTurn.current.threadId &&
          message.turnId &&
          message.running === false &&
          liveTurn.current.turnId &&
          message.turnId !== liveTurn.current.turnId
        )
          return;
        if (message.running === false && message.turnId && message.turnStatus) {
          reconciledTurns.current.add(`${message.threadId}:${message.turnId}`);
          while (reconciledTurns.current.size > 128)
            reconciledTurns.current.delete(reconciledTurns.current.values().next().value!);
        }
        if (message.turnStatus === "completed" && message.threadId && message.turnId) {
          const thread = threadsRef.current.find((entry) => entry.id === message.threadId);
          notifyTaskComplete(
            message.threadId,
            message.turnId,
            thread?.name || thread?.preview || "",
          );
        }
        const nextStatus =
          message.threadStatus ||
          (typeof message.running === "boolean"
            ? { type: message.running ? "active" : "idle" }
            : null);
        if (!queueState && message.threadId && nextStatus) {
          setThreads((old) =>
            old.map((thread) =>
              thread.id === message.threadId
                ? { ...thread, queued: false, status: nextStatus }
                : thread,
            ),
          );
          setArchivedThreads((old) =>
            old.map((thread) =>
              thread.id === message.threadId
                ? { ...thread, queued: false, status: nextStatus }
                : thread,
            ),
          );
        }
        if (!message.threadId || message.threadId === activeRef.current?.id) {
          if (message.turnId && (message.turnStartedAt || message.turnCompletedAt))
            setItems((old) => {
              const ordered =
                message.running === true && message.messageId
                  ? updateSentItem(old, message.messageId, { turnId: message.turnId })
                  : old;
              const lastUser = ordered.reduce(
                (last, item, index) => (item.type === "user_message" ? index : last),
                -1,
              );
              return ordered.map((item, index) =>
                item.turnId === message.turnId ||
                (!queueState && message.running === true && index === lastUser && !item.turnId)
                  ? {
                      ...item,
                      turnId: message.turnId,
                      ...(message.turnStartedAt ? { turnStartedAt: message.turnStartedAt } : {}),
                      ...(message.turnCompletedAt
                        ? { turnCompletedAt: message.turnCompletedAt }
                        : {}),
                      ...(typeof message.turnDurationMs === "number"
                        ? { turnDurationMs: message.turnDurationMs }
                        : {}),
                    }
                  : item,
              );
            });
          if (message.items) setItems((old) => mergeItems(old, message.items));
          if (message.diff !== undefined) setDiff(message.diff);
          if (message.tokenUsage) setThreadUsage(message.tokenUsage);
          if (message.compaction) setCompaction(message.compaction);
          const nextRunning = message.threadId
            ? message.threadStatus
              ? message.threadStatus.type === "active"
              : message.running
            : undefined;
          if (!queueState && typeof nextRunning === "boolean") {
            liveTurn.current = {
              threadId: message.threadId,
              turnId: nextRunning ? message.turnId || liveTurn.current.turnId : undefined,
              running: nextRunning,
            };
            setRunning(nextRunning);
            setQueued(false);
            if (!nextRunning) {
              setTurnId(undefined);
            }
          }
          if (!queueState && message.turnId && nextRunning !== false) setTurnId(message.turnId);
        }
      } else if (message.type === "turn.queued") {
        recordReceipt(message.messageId, true);
        const prompt = outgoing.current.get(message.messageId);
        if (prompt) saveOutgoing({ ...prompt, state: "queued" });
        if (!queueState && !supersededSubmission)
          setThreads((old) =>
            old.map((thread) =>
              thread.id === message.threadId ? { ...thread, queued: true } : thread,
            ),
          );
        if (message.threadId === activeRef.current?.id) {
          if (!queueState && !supersededSubmission) {
            setQueued(true);
            setRunning(true);
            liveTurn.current = { threadId: message.threadId, running: true };
          }
          setItems((old) => {
            if (old.some((item) => item.id === message.messageId))
              return old.map((item) =>
                item.id === message.messageId &&
                item.type === "user_message" &&
                ["sending", "unknown"].includes(item.delivery || "")
                  ? { ...item, delivery: "queued" }
                  : item,
              );
            return message.item ? mergeItems(old, [message.item]) : old;
          });
        }
      } else if (message.type === "turn.unconfirmed") {
        const prompt = outgoing.current.get(message.messageId);
        if (prompt) saveOutgoing({ ...prompt, state: "unknown" });
        if (message.threadId === activeRef.current?.id) {
          setItems((old) =>
            old.map((item) =>
              item.type === "user_message" && item.id === message.messageId
                ? { ...item, delivery: "unknown", failure: message.message }
                : item,
            ),
          );
          if (!queueState && !supersededSubmission) {
            setRunning(true);
            setQueued(false);
            setTurnStatusError("Task status is unknown. Checking with Codex automatically.");
          }
        }
      } else if (message.type === "turn.failed") {
        recordReceipt(message.messageId, false);
        const prompt = outgoing.current.get(message.messageId);
        if (message.cancelled) forgetOutgoing(message.messageId);
        else if (prompt) saveOutgoing({ ...prompt, state: "failed" });
        if (!queueState && !supersededSubmission)
          setThreads((old) =>
            old.map((thread) =>
              thread.id === message.threadId
                ? { ...thread, queued: false, status: { type: "idle" } }
                : thread,
            ),
          );
        if (!supersededSubmission) lastAttempt.current = null;
        if (message.threadId === activeRef.current?.id) {
          if (!queueState && !supersededSubmission) {
            setQueued(false);
            setRunning(false);
            setTurnId(undefined);
            liveTurn.current = { threadId: message.threadId, running: false };
          }
          setItems((old) =>
            message.cancelled
              ? old.filter((item) => item.id !== message.messageId)
              : old.map((item) =>
                  item.id === message.messageId && item.type === "user_message"
                    ? { ...item, delivery: "failed", failure: message.message }
                    : item,
                ),
          );
        }
      } else if (message.type === "turn.accepted") {
        recordReceipt(message.messageId, true);
        const prompt = outgoing.current.get(message.messageId);
        // Commit the preview only once Codex has accepted the user message.
        if (prompt) {
          const preview = (
            prompt.text.trim().replace(/\s+/g, " ") ||
            prompt.attachments.map((item) => item.name).join(", ")
          ).slice(0, 30);
          const updatePreview = (thread: Thread) =>
            thread.id === prompt.threadId &&
            !thread.name &&
            (!thread.preview || thread.preview === "New thread") &&
            preview
              ? { ...thread, preview }
              : thread;
          setThreads((old) => old.map(updatePreview));
          setActive((old) => (old ? updatePreview(old) : old));
          forgetOutgoing(message.messageId);
        }
        const superseded =
          supersededSubmission ||
          (message.threadId === liveTurn.current.threadId &&
            liveTurn.current.turnId &&
            liveTurn.current.turnId !== message.turnId);
        if (!queueState && message.threadId && !superseded)
          setThreads((old) =>
            old.map((thread) =>
              thread.id === message.threadId
                ? {
                    ...thread,
                    queued: false,
                    status: { type: message.running === false ? "idle" : "active" },
                  }
                : thread,
            ),
          );
        if (message.threadId !== activeRef.current?.id) return;
        if (message.collaborationMode && !superseded) setMode(message.collaborationMode);
        if (!queueState && !superseded) {
          setQueued(false);
          setTurnId(message.running === false ? undefined : message.turnId);
          setRunning(message.running !== false);
          liveTurn.current = {
            threadId: message.threadId,
            turnId: message.running === false ? undefined : message.turnId,
            running: message.running !== false,
          };
        }
        if (message.messageId)
          setItems((old) =>
            updateSentItem(
              old,
              message.messageId,
              {
                turnId: message.turnId,
                ...(Array.isArray(message.attachments) && {
                  attachments: message.attachments.map((attachment: any) => ({
                    ...attachment,
                    data: undefined,
                  })),
                }),
              },
              message.item,
            ),
          );
      } else if (message.type === "turn.status") {
        if (message.stale) return;
        if (queueState) {
          if (message.threadId !== activeRef.current?.id) return;
          setTurnStatusError(
            message.unconfirmed ? "Task status is unknown. Checking with Codex automatically." : "",
          );
          const completedKey = `${message.threadId}:${message.completedTurnId}`;
          if (
            !queueState.running &&
            !queueState.waiting &&
            message.completedTurnId &&
            !reconciledTurns.current.has(completedKey) &&
            beginSessionLoading(message.threadId, "Refreshing task result", true)
          ) {
            reconciledTurns.current.add(completedKey);
            while (reconciledTurns.current.size > 128)
              reconciledTurns.current.delete(reconciledTurns.current.values().next().value!);
            void sendRef.current({ type: "thread.resume", threadId: message.threadId });
          }
          return;
        }
        const latestId = latestSubmissions.current.get(message.threadId);
        const pending = latestId ? outgoing.current.get(latestId) : undefined;
        if (
          pending &&
          ["sending", "queued"].includes(pending.state) &&
          message.messageId !== latestId
        )
          return;
        if (message.threadId === liveTurn.current.threadId && liveTurn.current.running) {
          if (message.messageId && latestId && message.messageId !== latestId) return;
          if (
            !message.running &&
            !message.queued &&
            liveTurn.current.turnId &&
            message.completedTurnId !== liveTurn.current.turnId
          )
            return;
        }
        if (
          submitting.current &&
          latestSubmissions.current.has(message.threadId) &&
          latestSubmissions.current.get(message.threadId) !== message.messageId
        )
          return;
        const isRunning = Boolean(message.running || message.queued || message.unconfirmed);
        setThreads((old) =>
          old.map((thread) =>
            thread.id === message.threadId
              ? {
                  ...thread,
                  queued: Boolean(message.queued),
                  status: { type: message.running ? "active" : "idle" },
                }
              : thread,
          ),
        );
        if (message.threadId !== activeRef.current?.id) return;
        const wasRunning =
          liveTurn.current.threadId === message.threadId && liveTurn.current.running;
        liveTurn.current = {
          threadId: message.threadId,
          running: isRunning,
          turnId: message.turnId,
        };
        setRunning(isRunning);
        setQueued(Boolean(message.queued));
        setTurnId(message.turnId);
        setTurnStatusError(
          message.unconfirmed
            ? "Task status is unknown. Codex has not confirmed this turn; checking again automatically."
            : "",
        );
        const completedKey = `${message.threadId}:${message.completedTurnId}`;
        if (
          !isRunning &&
          (wasRunning || (message.completedTurnId && !reconciledTurns.current.has(completedKey))) &&
          beginSessionLoading(message.threadId, "Refreshing task result", true)
        ) {
          reconciledTurns.current.add(completedKey);
          while (reconciledTurns.current.size > 128)
            reconciledTurns.current.delete(reconciledTurns.current.values().next().value!);
          void sendRef.current({ type: "thread.resume", threadId: message.threadId });
        }
      } else if (message.type === "fs.entries") {
        pending.current.get(`list:${message.path}`)?.(message);
        pending.current.delete(`list:${message.path}`);
      } else if (message.type === "fs.file") {
        pending.current.get(`read:${message.path || message.file?.path}`)?.(message);
        pending.current.delete(`read:${message.path || message.file?.path}`);
      } else if (message.type === "fs.saved") {
        pending.current.get(`write:${message.path || message.file?.path}`)?.(message);
        pending.current.delete(`write:${message.path || message.file?.path}`);
      } else if (message.type === "fs.created") {
        pending.current.get(`create:${message.requestId}`)?.(message);
        pending.current.delete(`create:${message.requestId}`);
      } else if (message.type === "fs.deleted") {
        pending.current.get(`delete:${message.requestId}`)?.(message);
        pending.current.delete(`delete:${message.requestId}`);
      } else if (message.type === "workspace.entries") {
        pending.current.get(`workspace:${message.path}`)?.(message.entries);
        pending.current.delete(`workspace:${message.path}`);
        setMeta((old) => ({ ...old, workspaceBase: message.base }));
      } else if (message.type === "workspace.selected") {
        const availableModels = modelsRef.current;
        const configured = availableModels.find(
          (item) => item.model === message.defaultModel || item.id === message.defaultModel,
        );
        const preferred = configured || availableModels.find((item) => item.isDefault);
        const nextModel = message.defaultModel || preferred?.model || "";
        const nextEffort =
          message.defaultEffort ||
          configured?.defaultReasoningEffort ||
          preferred?.defaultReasoningEffort ||
          "";
        setDefaultModel(nextModel);
        setDefaultEffort(nextEffort);
        setModel(nextModel);
        setEffort(nextEffort);
        const selected = message.workspaceSelected ?? true;
        setWorkspaceNotice("");
        setMeta((old) => ({
          ...old,
          ...message,
          workspaceSelected: selected,
          sessionFileThreads: [],
        }));
        setWorkspacePicker(!selected);
        setFiles(false);
        setFileTarget("");
        setFileScope("workspace");
        const fileUrl = new URL(location.href);
        fileUrl.searchParams.delete("file");
        fileUrl.searchParams.delete("scope");
        history.replaceState(null, "", fileUrl);
        finishSessionLoading("new");
        activeRef.current = null;
        setActive(null);
        setRunning(false);
        setQueued(false);
        setTurnId(undefined);
        updateSessionUrl();
        setItems([]);
        setMessageHistory({ cursor: null, hasEarlier: false, loading: false });
        setDiff("");
        setThreadUsage(null);
        setCompaction(null);
      } else if (message.type === "system.usage") setResources(message.usage);
      else if (message.type === "account.usage") setAccount(message);
      else if (message.type === "error") {
        if (message.action === "turn.status") {
          if (message.threadId === activeRef.current?.id)
            setTurnStatusError(
              "Task status is unknown. Could not verify it with Codex; checking again automatically.",
            );
          return;
        }
        if (
          ["input.respond", "approval.respond", "workspace.select", "settings.update"].includes(
            message.action,
          )
        )
          return;
        finishSessionLoading();
        if (message.action === "runtime.restart" || message.action === "runtime.start")
          setBoot({ active: false, stage: "error", error: message.message });
        if (["turn.send", "thread.create"].includes(message.action)) {
          if (
            message.action === "thread.create" &&
            /workspace selection expired|choose a workspace first/i.test(message.message || "")
          ) {
            setWorkspaceNotice(
              "The workspace selection expired after the server restarted. Choose the folder again to continue.",
            );
            setWorkspacePicker(true);
          }
          const prompt = outgoing.current.get(message.messageId);
          const unknown = Boolean(message.deliveryUnknown);
          if (prompt) saveOutgoing({ ...prompt, state: unknown ? "unknown" : "failed" });
          if (!unknown) recordReceipt(message.messageId, false);
          if (message.action === "thread.create" && !activeRef.current) {
            setRunning(false);
            setQueued(false);
          }
          if (!message.transportError) lastAttempt.current = null;
          setItems((old) =>
            old.map((item) =>
              item.id === message.messageId && item.type === "user_message"
                ? { ...item, delivery: unknown ? "unknown" : "failed", failure: message.message }
                : item,
            ),
          );
          if (message.action === "turn.send") return;
        }
        setMessageHistory((old) => ({ ...old, loading: false }));
        setItems((old) => [
          ...old,
          { type: "error", id: `e-${crypto.randomUUID()}`, message: message.message },
        ]);
      }
    },
    [
      recordReceipt,
      saveOutgoing,
      forgetOutgoing,
      finishSessionLoading,
      beginSessionLoading,
      notifyTaskComplete,
      notifyPendingInteraction,
      syncInteractions,
      updateInteractions,
      commitInteractions,
    ],
  );
  const {
    connected,
    connectionError,
    retry: retryConnection,
    send,
    upload: sendFile,
  } = useApiTransport(onMessage, demo);
  const sendRef = useRef(send);
  sendRef.current = send;
  useEffect(() => {
    if (demo || !standalone) return;
    let live = true;
    void readOutgoing()
      .then((messages) => {
        if (!live) return;
        for (const prompt of messages) {
          if (touchedOutgoing.current.has(prompt.id)) continue;
          outgoing.current.set(prompt.id, {
            ...prompt,
            state: prompt.state === "failed" ? "failed" : "unknown",
          });
        }
        setRecoveryVersion((value) => value + 1);
      })
      .catch(() => {
        if (live) setRecoveryError("Saved pending messages could not be loaded.");
      });
    return () => {
      live = false;
    };
  }, [standalone]);
  useEffect(() => {
    if (!active?.id || !recoveryVersion) return;
    const pending = [...outgoing.current.values()].filter(
      (prompt) => prompt.threadId === active.id,
    );
    const unresolved: OutgoingSubmission[] = [];
    for (const prompt of pending) {
      const saved = itemsRef.current.find(
        (item) => item.id === prompt.id && item.type === "user_message",
      );
      if (saved?.type === "user_message" && (!saved.delivery || saved.delivery === "sent")) {
        recordReceipt(prompt.id, true);
        forgetOutgoing(prompt.id);
      } else if (saved?.type === "user_message" && saved.delivery === "queued") {
        recordReceipt(prompt.id, true);
        saveOutgoing({ ...prompt, state: "queued" });
      } else unresolved.push(prompt);
    }
    if (unresolved.length) setItems((old) => mergeItems(old, unresolved.map(outgoingItem)));
    const latest = unresolved
      .filter((prompt) => prompt.state === "unknown")
      .sort((a, b) => b.timestamp - a.timestamp)[0];
    if (latest)
      setRestoreDraft({
        ...latest,
        id: `recovery:${latest.id}`,
        submissionId: latest.id,
        preserveCurrent: true,
      });
  }, [active?.id, recoveryVersion, recordReceipt, forgetOutgoing, saveOutgoing]);
  const unconfirmedId = [...outgoing.current.values()].find(
    (prompt) => prompt.threadId === active?.id && prompt.state === "unknown",
  )?.id;
  useEffect(() => {
    if (demo || !active?.id || (!running && !queued && !unconfirmedId)) return;
    const threadId = active.id;
    let live = true;
    let timer = 0;
    const check = async () => {
      if (!live) return;
      if (!document.hidden && connected) {
        const quietFor = Date.now() - (lastTurnActivity.current.get(threadId) || 0);
        if (unconfirmedId || quietFor >= 45_000)
          await send({ type: "turn.status", threadId, clientUserMessageId: unconfirmedId });
      }
      if (live) timer = window.setTimeout(check, 30_000);
    };
    timer = window.setTimeout(check, unconfirmedId ? 5000 : 45_000);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [active?.id, running, queued, unconfirmedId, connected, send]);
  const changePermission = async (next: PermissionPreset) => {
    if (permissionSavingRef.current || next === permission) return;
    setPermissionError("");
    if (demo) {
      setPermission(next);
      return;
    }
    permissionSavingRef.current = true;
    setPermissionSaving(true);
    try {
      const messages = await send({ type: "settings.update", permission: next });
      if (!messages.some((message) => message.type === "settings.updated"))
        setPermissionError(
          messages.find((message) => message.type === "error")?.message ||
            "Could not save the permission setting. Try again.",
        );
    } catch (error) {
      setPermissionError(error instanceof Error ? error.message : "Could not save permissions");
    } finally {
      permissionSavingRef.current = false;
      setPermissionSaving(false);
    }
  };
  useEffect(() => {
    const previous = previousNotificationStatus.current;
    previousNotificationStatus.current = notifications.status;
    if (previous === "granted" || notifications.status !== "granted") return;
    for (const item of pendingInteractions) {
      const thread = threadsRef.current.find((entry) => entry.id === item.threadId);
      notifyInteraction(item.threadId, item.id, item.type, thread?.name || thread?.preview || "");
    }
  }, [notifications.status, pendingInteractions, notifyInteraction]);
  useEffect(() => {
    if (demo || !connected || meta.codexStatus !== "ready" || !sessionToResume.current) return;
    const threadId = sessionToResume.current;
    sessionToResume.current = "";
    beginSessionLoading(threadId, "Opening session");
    send({ type: "thread.resume", threadId });
  }, [connected, meta.codexStatus, send, beginSessionLoading]);
  useEffect(() => {
    if (!settings || demo || !connected) return;
    send({ type: "system.usage" });
    if (standalone && meta.codexStatus === "ready") send({ type: "account.usage" });
    const timer = window.setInterval(() => {
      if (!document.hidden) void send({ type: "system.usage" });
    }, 3000);
    return () => window.clearInterval(timer);
  }, [settings, connected, meta.codexStatus, send, standalone]);
  useEffect(() => {
    if (compaction?.status !== "completed" || !compaction.at) return;
    const at = compaction.at;
    const timer = window.setTimeout(
      () => setCompaction((current) => (current?.at === at ? null : current)),
      6000,
    );
    return () => window.clearTimeout(timer);
  }, [compaction]);
  useEffect(() => {
    if (preserveInitialFile.current && active?.id !== initialSession) return;
    if (fileTarget && (fileScope === "thread" ? Boolean(active) : meta.workspaceSelected))
      setFiles(true);
  }, [fileTarget, meta.workspaceSelected, fileScope, active]);

  const mayChangeContext = () =>
    !files ||
    window.dispatchEvent(new Event("codex:before-workspace-change", { cancelable: true }));
  const create = () => {
    if (submitting.current || sessionLoadingRef.current || workspaceSelectingRef.current) return;
    if (!mayChangeContext()) return;
    if (!demo && !beginSessionLoading("new", label("Preparing new session", "正在准备新会话")))
      return;
    setSidebar(false);
    setFiles(false);
    setFileTarget("");
    setFileScope("workspace");
    const fileUrl = new URL(location.href);
    fileUrl.searchParams.delete("file");
    fileUrl.searchParams.delete("scope");
    history.replaceState(null, "", fileUrl);
    activeRef.current = null;
    setQueued(false);
    setMode("default");
    setDiff("");
    setItems([]);
    setMessageHistory({ cursor: null, hasEarlier: false, loading: false });
    setActive(null);
    updateSessionUrl();
    setThreadUsage(null);
    setCompaction(null);
    setRunning(false);
    setModel(defaultModel);
    setEffort(defaultEffort);
    if (demo) {
      const thread = {
        id: `demo-${Date.now()}`,
        preview: "New thread",
        updatedAt: Date.now() / 1000,
      };
      setThreads((old) => [thread, ...old]);
      setActive(thread);
      setItems([]);
    } else {
      setWorkspacePicker(false);
      setMeta((old) => ({
        ...old,
        workspace: "",
        workspaceSelected: false,
        workspaceToken: "",
        sessionFileThreads: [],
      }));
      void send({ type: "workspace.reset" });
    }
  };
  const select = (id: string) => {
    if (submitting.current || sessionLoadingRef.current || workspaceSelectingRef.current) return;
    if (id === activeRef.current?.id) {
      setSidebar(false);
      return;
    }
    if (!mayChangeContext()) return;
    if (demo) {
      setSidebar(false);
      setFiles(false);
      setFileTarget("");
      setFileScope("workspace");
      const fileUrl = new URL(location.href);
      fileUrl.searchParams.delete("file");
      fileUrl.searchParams.delete("scope");
      history.replaceState(null, "", fileUrl);
      updateSessionUrl(id);
      setActive(
        initialDemoThreads.find((entry) => entry.id === id) ||
          threads.find((entry) => entry.id === id) ||
          null,
      );
      setItems(id === "demo" ? demoItems : []);
      setDiff(id === "demo" ? diffFromItems(initialDemoItems) : "");
      return;
    }
    if (!beginSessionLoading(id, label("Opening session", "正在打开会话"))) return;
    setSidebar(false);
    setMessageHistory({ cursor: null, hasEarlier: false, loading: false });
    send({ type: "thread.resume", threadId: id });
  };
  const branchFrom = (sourceTurnId: string) => {
    if (
      !active ||
      readOnly ||
      !sourceTurnId ||
      submitting.current ||
      permissionSavingRef.current ||
      sessionLoadingRef.current ||
      workspaceSelectingRef.current
    )
      return;
    const branchableItems = getBranchableResponseIds({ items, running, queued, turnId });
    if (!items.some((item) => item.turnId === sourceTurnId && branchableItems.has(item.id))) return;
    if (!mayChangeContext()) return;
    if (demo) {
      setFiles(false);
      setFileTarget("");
      setFileScope("workspace");
      const fileUrl = new URL(location.href);
      fileUrl.searchParams.delete("file");
      fileUrl.searchParams.delete("scope");
      history.replaceState(null, "", fileUrl);
      const boundary = lastTurnIndex(items, sourceTurnId);
      const branchItems = boundary >= 0 ? items.slice(0, boundary + 1) : items;
      const thread: Thread = {
        ...active,
        id: `branch-${Date.now()}`,
        forkedFromId: active.id,
        status: { type: "idle" },
        queued: false,
        createdAt: Date.now() / 1000,
        updatedAt: Date.now() / 1000,
      };
      setThreads((old) => [thread, ...old]);
      activeRef.current = thread;
      setActive(thread);
      updateSessionUrl(thread.id);
      setItems(branchItems);
      setDiff(diffFromItems(branchItems));
      setRunning(false);
      setQueued(false);
      setTurnId(undefined);
      return;
    }
    if (beginSessionLoading(`fork:${active.id}`, "Creating branch"))
      send({ type: "thread.fork", threadId: active.id, turnId: sourceTurnId });
  };
  const mutateThread = (action: "archive" | "unarchive" | "delete", id: string) => {
    if (workspaceSelectingRef.current) return;
    if (
      delivery &&
      [active, ...threads, ...archivedThreads].some(
        (entry) => entry?.id === id && entry.deliveryReadOnly,
      )
    )
      return;
    if (action !== "unarchive" && activeRef.current?.id === id && !mayChangeContext()) return;
    if (!demo) return send({ type: `thread.${action}`, threadId: id });
    const source = [...threads, ...archivedThreads];
    const thread = source.find((entry) => entry.id === id);
    setThreads((old) => old.filter((entry) => entry.id !== id));
    setArchivedThreads((old) => old.filter((entry) => entry.id !== id));
    if (action === "archive" && thread) setArchivedThreads((old) => [thread, ...old]);
    if (action === "unarchive" && thread) setThreads((old) => [thread, ...old]);
    if (active?.id === id && action !== "unarchive") {
      setFiles(false);
      setFileTarget("");
      setFileScope("workspace");
      const fileUrl = new URL(location.href);
      fileUrl.searchParams.delete("file");
      fileUrl.searchParams.delete("scope");
      history.replaceState(null, "", fileUrl);
      setActive(null);
      setItems([]);
      setDiff("");
    }
  };
  const modelOptions = delivery ? {} : { model, effort };
  const sendTurn = async (
    text: string,
    attachments: ComposerAttachment[],
    nextMode: CollaborationMode = mode,
    submissionId?: string,
  ) => {
    if (
      (delivery && activeRef.current?.deliveryReadOnly) ||
      (demo && running) ||
      submitting.current ||
      sessionLoadingRef.current ||
      workspaceSelectingRef.current ||
      permissionSavingRef.current
    )
      return false;
    if (!activeRef.current && !metaRef.current.workspaceSelected) {
      setWorkspacePicker(true);
      return false;
    }
    submitting.current = true;
    setSending(true);
    setTurnStatusError("");
    let submittedThreadId = activeRef.current?.id || "";
    let submittedMessageId = "";
    try {
      const plugin = workbench.plugin;
      if (delivery?.sidebar && (!plugin || !workbench.frameActive))
        throw new Error("领域侧栏尚未就绪，请打开侧栏后重试。");
      const expectsTools =
        !demo && workbench.frameActive && isAppWorkbench(plugin) && !!plugin.tools;
      const binding = workbenchBinding.current;
      if (expectsTools && binding?.frameId !== workbench.frameId)
        throw new Error("工作台还在连接，等右侧显示「Agent 工具已连接」后再发送。");
      const workbenchToken = expectsTools ? binding?.token : undefined;
      let thread = activeRef.current;
      if (!thread && !demo) {
        const created = await send({
          type: "thread.create",
          workspace: metaRef.current.workspace,
          workspaceToken: metaRef.current.workspaceToken,
          ...modelOptions,
          workbenchBinding: workbenchToken,
        });
        thread = created.find((entry) => entry.type === "thread.active")?.thread;
        if (!thread) {
          setRunning(false);
          return false;
        }
        workbench.transfer(thread.id);
      }
      submittedThreadId = thread?.id || "";
      const signature = JSON.stringify([
        thread?.id,
        nextMode,
        text,
        attachments.map((item) => item.id),
      ]);
      const localId =
        submissionId ||
        (lastAttempt.current?.signature === signature
          ? lastAttempt.current.id
          : crypto.randomUUID());
      submittedMessageId = localId;
      latestSubmissions.current.set(thread?.id || "demo", localId);
      while (latestSubmissions.current.size > 256)
        latestSubmissions.current.delete(latestSubmissions.current.keys().next().value!);
      lastAttempt.current = { signature, id: localId };
      saveOutgoing({
        id: localId,
        text,
        attachments,
        threadId: thread?.id || "demo",
        mode: nextMode,
        state: "sending",
        timestamp: Date.now(),
      });
      while (outgoing.current.size > 12) forgetOutgoing(outgoing.current.keys().next().value!);
      setItems((old) =>
        mergeItems(old, [
          {
            type: "user_message",
            id: localId,
            text,
            attachments: attachments.map(displayAttachment),
            timestamp: Date.now(),
            delivery: "sending",
          },
        ]),
      );
      setScrollRequest((value) => value + 1);
      if (demo) {
        setRunning(true);
        setItems((old) =>
          old.map((item) =>
            item.id === localId && item.type === "user_message"
              ? { ...item, delivery: "sent" }
              : item,
          ),
        );
        if (nextMode === "plan") {
          setMode("plan");
          setItems((old) =>
            mergeItems(old, [
              { ...demoPlanItems[1], id: `plan-${crypto.randomUUID()}`, timestamp: Date.now() },
            ]),
          );
          setRunning(false);
          return true;
        }
        setMode(nextMode);
        const id = `reply-${Date.now()}`;
        const words =
          "I am streaming this response while reasoning and tool activity remain visible.".split(
            " ",
          );
        let index = 0;
        const timer = window.setInterval(() => {
          if (activeRef.current?.id !== submittedThreadId) {
            window.clearInterval(timer);
            return;
          }
          setItems((old) =>
            mergeItems(old, [
              {
                type: "assistant_message",
                id,
                text: `${words[index++]} `,
                streaming: true,
                delta: true,
              },
            ]),
          );
          if (index >= words.length) {
            window.clearInterval(timer);
            setItems((old) =>
              mergeItems(old, [
                { type: "assistant_message", id, text: words.join(" "), streaming: false },
              ]),
            );
            setRunning(false);
          }
        }, 75);
        return true;
      }
      const result = await send({
        type: "turn.send",
        threadId: thread!.id,
        clientUserMessageId: localId,
        text,
        attachments,
        ...modelOptions,
        collaborationMode: nextMode,
        workbenchBinding: workbenchToken,
      });
      const accepted = result.some(
        (entry) => entry.type === "turn.queued" || entry.type === "turn.accepted",
      );
      if (accepted) {
        lastAttempt.current = null;
        setMode(nextMode);
      }
      return accepted;
    } catch (error) {
      if (activeRef.current?.id === submittedThreadId) {
        setItems((old) =>
          old.map((item) =>
            item.id === submittedMessageId && item.type === "user_message"
              ? {
                  ...item,
                  delivery: "failed",
                  failure: error instanceof Error ? error.message : "Could not send message",
                }
              : item,
          ),
        );
      }
      recordReceipt(submittedMessageId, false);
      const prompt = outgoing.current.get(submittedMessageId);
      if (prompt) saveOutgoing({ ...prompt, state: "failed" });
      throw error;
    } finally {
      setSending(false);
      submitting.current = false;
    }
  };
  const request = useCallback(
    <T,>(_key: string, message: any) =>
      new Promise<T>((resolve) => {
        if (!demo) {
          const requestId = crypto.randomUUID();
          const timer = window.setTimeout(() => {
            pending.current.delete(requestId);
            resolve({ error: "Request timed out" } as T);
          }, 121_000);
          pending.current.set(requestId, (value) => {
            window.clearTimeout(timer);
            resolve(value);
          });
          void send({
            ...message,
            requestId,
            workspace: metaRef.current.workspace,
            workspaceToken: metaRef.current.workspaceToken,
            threadId: activeRef.current?.id,
          });
          return;
        }
        window.setTimeout(() => {
          let value: any;
          if (message.type === "fs.read") {
            const content =
              message.scope === "thread"
                ? "# Session notes\n\nAttachments and standalone deliverables for this conversation appear here.\n"
                : "import { z } from 'zod';\n\nconst userSchema = z.object({\n  email: z.string().email(),\n  name: z.string().min(1),\n});\n\nexport async function createUser(req, res) {\n  const result = userSchema.safeParse(req.body);\n  if (!result.success) {\n    return res.status(400).json({ error: 'Invalid input' });\n  }\n}";
            value = {
              file: {
                path: message.path,
                content,
                size: content.length,
                previewable: true,
                kind: "text",
                mime: "text/plain",
              },
            };
          } else if (message.type === "fs.write")
            value = {
              file: {
                path: message.path,
                content: message.content,
                size: message.content.length,
                previewable: true,
                kind: "text",
                mime: "text/plain",
              },
            };
          else if (message.type === "fs.create")
            value = {
              file: {
                path: [message.directory, message.name].filter(Boolean).join("/"),
                content: "",
                size: 0,
                previewable: true,
                kind: "text",
                mime: "text/plain",
              },
            };
          else if (message.type === "fs.delete") value = { file: { path: message.path } };
          else if (message.type === "workspace.list") {
            const folders: Record<string, string[]> = {
              "/": ["home", "srv", "tmp"],
              "/home": ["demo"],
              "/home/demo": ["project", "code", "projects", ".codex"],
              "/home/demo/code": ["project"],
              "/home/demo/projects": ["project"],
              "/srv": ["project"],
            };
            const directory = message.path?.replace(/\/$/, "") || "/";
            value = (folders[directory] || [])
              .filter((name) => message.showHidden || !name.startsWith("."))
              .map((name) => ({
                name,
                path: `${directory === "/" ? "" : directory}/${name}`,
                type: "directory",
              }));
          } else if (message.scope === "thread")
            value = [{ name: "session-notes.md", path: "session-notes.md", type: "file" }];
          else
            value = message.path
              ? [{ name: "users.ts", path: "src/server/users.ts", type: "file" }]
              : [
                  { name: "src", path: "src", type: "directory" },
                  { name: "package.json", path: "package.json", type: "file" },
                  { name: "README.md", path: "README.md", type: "file" },
                ];
          resolve(value);
        }, 50);
      }),
    [send],
  );
  const loadFiles = useCallback(
    async (path: string) => {
      const result = await request<any>(`list:${path}`, {
        scope: fileScope,
        type: "fs.list",
        path,
      });
      if (Array.isArray(result)) return result as FileEntry[];
      if (result.error) throw new Error(result.error);
      return result.entries as FileEntry[];
    },
    [request, fileScope],
  );
  const searchFiles = useCallback(
    async (query: string) => {
      if (demo)
        return {
          entries: (fileScope === "thread"
            ? [{ name: "session-notes.md", path: "session-notes.md", type: "file" as const }]
            : [
                { name: "package.json", path: "package.json", type: "file" as const },
                { name: "README.md", path: "README.md", type: "file" as const },
              ]
          ).filter((item) => item.path.toLowerCase().includes(query.toLowerCase())),
          truncated: false,
        };
      const result = await request<any>(`search:${query}`, {
        scope: fileScope,
        type: "fs.search",
        query,
      });
      if (result.error || result.type === "error") throw new Error(result.error || result.message);
      return result;
    },
    [request, fileScope],
  );
  const readFile = useCallback(
    async (path: string) => {
      const result = await request<any>(`read:${path}`, {
        scope: fileScope,
        type: "fs.read",
        path,
      });
      if (result.error) throw new Error(result.error);
      return result.file;
    },
    [request, fileScope],
  );
  const writeFile = useCallback(
    async (path: string, content: string, revision?: string) => {
      const result = await request<any>(`write:${path}`, {
        scope: fileScope,
        type: "fs.write",
        path,
        content,
        revision,
      });
      if (result.error) throw new Error(result.error);
      return result.file;
    },
    [request, fileScope],
  );
  const uploadFile = useCallback(
    async (directory: string, file: File, onProgress: (loaded: number) => void) => {
      if (demo) {
        onProgress(file.size);
        await new Promise((resolve) => window.setTimeout(resolve, 150));
        return;
      }
      const threadId = activeRef.current?.id;
      const fields = new URLSearchParams({
        scope: fileScope,
        directory,
        name: file.name,
        ...(threadId ? { threadId } : { workspaceToken: metaRef.current.workspaceToken }),
      });
      await sendFile(file, fields, onProgress);
    },
    [sendFile, fileScope],
  );
  const createFile = useCallback(
    async (directory: string, name: string) => {
      const requestId = crypto.randomUUID();
      const result = await request<any>(`create:${requestId}`, {
        scope: fileScope,
        type: "fs.create",
        requestId,
        directory,
        name,
      });
      if (result.error) throw new Error(result.error);
      return result.file;
    },
    [request, fileScope],
  );
  const deleteFile = useCallback(
    async (path: string) => {
      const requestId = crypto.randomUUID();
      const result = await request<any>(`delete:${requestId}`, {
        scope: fileScope,
        type: "fs.delete",
        requestId,
        path,
      });
      if (result.error) throw new Error(result.error);
      return result.file as { path: string };
    },
    [request, fileScope],
  );
  const loadWorkspaces = useCallback(
    async (path: string, showHidden: boolean) => {
      const result = await request<any>(`workspace:${path}`, {
        type: "workspace.list",
        path,
        showHidden,
      });
      if (result.error) throw new Error(result.error);
      return Array.isArray(result) ? result : result.entries;
    },
    [request],
  );
  const resolveWorkspace = useCallback(
    async (path: string) => {
      if (demo) {
        const home = "/home/demo";
        const value = path;
        if (!value.trim()) throw new Error("Enter a folder path");
        const expanded =
          value === "~" ? home : value.startsWith("~/") ? `${home}/${value.slice(2)}` : value;
        const parts: string[] = [];
        for (const part of (expanded.startsWith("/") ? expanded : `/${expanded}`).split("/")) {
          if (!part || part === ".") continue;
          if (part === "..") parts.pop();
          else parts.push(part);
        }
        const absolute = `/${parts.join("/")}`;
        return { path: absolute.slice(1), absolute, base: "/" };
      }
      const result = await request<any>(`workspace-resolve:${path}`, {
        type: "workspace.resolve",
        path,
      });
      if (result.error || result.type === "error") throw new Error(result.error || result.message);
      return {
        path: result.path as string,
        absolute: result.absolute as string,
        base: result.base as string,
      };
    },
    [request],
  );
  const chooseWorkspace = async (path: string) => {
    if (submitting.current || sessionLoadingRef.current)
      throw new Error("Wait for the current operation to finish before changing folders.");
    if (
      files &&
      !window.dispatchEvent(new Event("codex:before-workspace-change", { cancelable: true }))
    )
      throw new Error("The current workspace was not changed.");
    if (demo) {
      setMeta((old) => ({
        ...old,
        workspace: path,
        workspaceSelected: true,
      }));
      setFiles(false);
      setFileTarget("");
      setFileScope("workspace");
      const fileUrl = new URL(location.href);
      fileUrl.searchParams.delete("file");
      fileUrl.searchParams.delete("scope");
      history.replaceState(null, "", fileUrl);
      setWorkspacePicker(false);
      setActive(null);
      updateSessionUrl();
      setItems([]);
      setDiff("");
      return;
    }
    const result = await send({ type: "workspace.select", path });
    const error = result.find((entry) => entry.type === "error");
    if (error) throw new Error(error.message);
  };

  const sidebarProps = {
    project: Boolean(delivery),
    threads: sidebarThreads(threads, active?.id, pendingInteractions),
    archivedThreads: sidebarThreads(archivedThreads, active?.id, pendingInteractions),
    active: active?.id,
    select,
    create,
    archive: (id: string) => mutateThread("archive", id),
    unarchive: (id: string) => mutateThread("unarchive", id),
    remove: (id: string) => mutateThread("delete", id),
    pendingInteractions:
      demo && active
        ? items
            .filter(
              (item) =>
                (item.type === "approval" || item.type === "question") && item.status === "pending",
            )
            .map((item) => ({
              threadId: active.id,
              id: item.id,
              type: item.type as "approval" | "question",
            }))
        : pendingInteractions,
    moreRecent: Boolean(threadCursors.recent),
    moreArchived: Boolean(threadCursors.archived),
    loadMore: (view: "recent" | "archived") => {
      if (threadListLoading.current.has(view)) return;
      threadListLoading.current.add(view);
      const cursor = threadCursors[view];
      return send({
        type: "thread.list",
        archived: view === "archived",
        cursor,
        refresh: !cursor,
      }).finally(() => threadListLoading.current.delete(view));
    },
  };
  const questions = items.filter(
    (item): item is Extract<UiItem, { type: "question" }> =>
      item.type === "question" && item.status === "pending",
  );
  const blockingQuestion = questions.some((item) => item.blocking);
  const approvals = items.filter(
    (item): item is Extract<UiItem, { type: "approval" }> =>
      item.type === "approval" && item.status === "pending",
  );
  const selectedApprovalId =
    reviewingApproval && reviewingApproval.threadId === active?.id ? reviewingApproval.id : "";
  const currentApproval = approvals.find((item) => item.id === selectedApprovalId);
  useEffect(() => {
    if (currentApproval || !active) return;
    const next = approvals.find((item) => !seenApprovals.current.has(`${active.id}:${item.id}`));
    if (next) {
      seenApprovals.current.add(`${active.id}:${next.id}`);
      while (seenApprovals.current.size > 256)
        seenApprovals.current.delete(seenApprovals.current.values().next().value!);
      setReviewingApproval({ threadId: active.id, id: next.id });
    } else if (reviewingApproval) setReviewingApproval(null);
  }, [items, active, currentApproval, reviewingApproval]);
  const answerQuestion = async (
    item: Extract<UiItem, { type: "question" }>,
    answers: QuestionAnswers,
    dismiss?: boolean,
  ) => {
    if (demo) {
      setItems((old) =>
        old.map((entry) =>
          entry.id === item.id
            ? { ...item, status: dismiss ? "dismissed" : "answered", answers }
            : entry,
        ),
      );
      return;
    }
    const result = await send({
      type: "input.respond",
      threadId: active?.id,
      questionId: item.id,
      answers,
      dismiss,
      ...modelOptions,
    });
    const error = result.find((entry) => entry.type === "error");
    if (error) throw new Error(error.message);
  };
  const jumpToQuestion = () => {
    const question = questions.find((item) => item.blocking) || questions[0];
    if (question)
      document
        .getElementById(`interaction-${question.id}`)
        ?.scrollIntoView({ behavior: "smooth", block: "start" });
  };
  const openInteraction = useCallback(
    (id: string) => {
      if (workspaceSelectingRef.current) return false;
      const item = items.find(
        (entry) => entry.id === id && (entry.type === "question" || entry.type === "approval"),
      );
      if (!item || !active) return false;
      setWorkspacePicker(false);
      if (files && !window.dispatchEvent(new Event("codex:open-interaction", { cancelable: true })))
        return false;
      setSettings(false);
      setChanges(false);
      setSidebar(false);
      if (item.type === "approval" && item.status === "pending") {
        seenApprovals.current.add(`${active.id}:${item.id}`);
        setReviewingApproval({ threadId: active.id, id: item.id });
      } else {
        setReviewingApproval(null);
        window.requestAnimationFrame(() =>
          document
            .getElementById(`interaction-${id}`)
            ?.scrollIntoView({ behavior: "smooth", block: "start" }),
        );
      }
      return true;
    },
    [items, active, files, workspaceSelecting],
  );
  useEffect(() => {
    const target = interactionToOpen.current;
    if (!target || active?.id !== target.threadId || !openInteraction(target.id)) return;
    interactionToOpen.current = null;
    const url = new URL(location.href);
    url.searchParams.delete("interaction");
    history.replaceState(null, "", url);
  }, [active?.id, openInteraction]);
  useEffect(() => {
    const listener = (event: Event) => {
      const target = (event as CustomEvent<{ threadId: string; interactionId: string }>).detail;
      if (target && typeof target.threadId === "string")
        setNotificationTarget({
          threadId: target.threadId,
          interactionId: target.interactionId || "",
        });
    };
    window.addEventListener("codex:open-thread", listener);
    return () => window.removeEventListener("codex:open-thread", listener);
  }, []);
  useEffect(() => {
    if (!notificationTarget) return;
    if (workspaceSelectingRef.current) return;
    if (active?.id === notificationTarget.threadId) {
      if (notificationTarget.interactionId) openInteraction(notificationTarget.interactionId);
      setNotificationTarget(null);
      return;
    }
    if (sessionLoadingRef.current) return;
    if (submitting.current) {
      const timer = window.setTimeout(() => setNotificationRetry((value) => value + 1), 500);
      return () => window.clearTimeout(timer);
    }
    setWorkspacePicker(false);
    if (
      files &&
      !window.dispatchEvent(new Event("codex:before-workspace-change", { cancelable: true }))
    ) {
      setNotificationTarget(null);
      return;
    }
    interactionToOpen.current = notificationTarget.interactionId
      ? { threadId: notificationTarget.threadId, id: notificationTarget.interactionId }
      : null;
    setSettings(false);
    setChanges(false);
    setSidebar(false);
    if (beginSessionLoading(notificationTarget.threadId, "Opening session")) {
      setMessageHistory({ cursor: null, hasEarlier: false, loading: false });
      void send({ type: "thread.resume", threadId: notificationTarget.threadId });
      setNotificationTarget(null);
    }
  }, [
    notificationTarget,
    notificationRetry,
    workspaceSelecting,
    active?.id,
    files,
    sessionLoading,
    openInteraction,
    beginSessionLoading,
    send,
  ]);
  const respondToApproval = async (
    item: Extract<UiItem, { type: "approval" }>,
    decision: ApprovalDecision,
  ) => {
    if (demo) {
      const key = typeof decision === "string" ? decision : Object.keys(decision)[0];
      setItems((old) =>
        old.map((entry) =>
          entry.id === item.id
            ? {
                ...item,
                status:
                  key === "decline" || key === "cancel"
                    ? ("denied" as const)
                    : ("approved" as const),
              }
            : entry,
        ),
      );
      return;
    }
    const result = await send({
      type: "approval.respond",
      threadId: active?.id,
      approvalId: item.requestId,
      decision,
    });
    const error = result.find((entry) => entry.type === "error");
    if (error) throw new Error(error.message);
  };
  const title = active?.name || active?.preview || label("New thread", "新会话");
  const openWorkspaceFile = useCallback(
    (path: string, scope: FileScope = "workspace") => {
      setFileScope(scope);
      setFileTarget(path);
      if (scope === "thread" || meta.workspaceSelected) setFiles(true);
      else setWorkspacePicker(true);
    },
    [meta.workspaceSelected],
  );
  const closeFiles = () => {
    setFiles(false);
    setFileTarget("");
    const url = new URL(location.href);
    if (url.searchParams.has("file")) {
      url.searchParams.delete("file");
      url.searchParams.delete("scope");
      history.replaceState(null, "", url);
    }
  };
  const oceanVisible = workbenchOpen && workbench.plugin?.id === "coastal-observatory";
  const docWorkbenchVisible = workbenchOpen && workbench.plugin?.id === "document-evidence";
  const obsWorkbenchVisible = workbenchOpen && workbench.plugin?.id === "station-observations";
  const workbenchDomain = workbenchOpen ? workbench.plugin?.id || "" : "";
  const threadStatusTone =
    approvals.length || blockingQuestion
      ? "attention"
      : sending || running
        ? "running"
        : queued
          ? "queued"
          : "idle";
  const emptyCopy = oceanVisible
    ? {
        title: "海洋观测分析",
        description: "在右侧海图选定潮位站或浮标，拖拽时间窗将 NOAA 实测与预报带入对话。",
      }
    : docWorkbenchVisible
      ? {
          title: "证据审阅与溯源",
          description: "在右侧检索 PDF 与文档，将带页码和哈希校验的原文摘录加入对话。",
        }
      : obsWorkbenchVisible
        ? {
            title: "站点观测质控",
            description: "在右侧圈选站点与时间窗，核查缺测、质量标记与垂直基准面。",
          }
        : undefined;
  const emptySuggestions = oceanVisible
    ? [
        {
          label: "解读潮位差异常",
          prompt:
            "请结合当前观测站点的实测潮位与天文潮预报，分析潮位差变化并评估是否存在缺测或轻度淹水风险。",
        },
        {
          label: "对比近岸与浮标海况",
          prompt: "请对比近岸潮位站与附近海上浮标的同步风浪、气压与水位变化，判断天气驱动特征。",
        },
      ]
    : docWorkbenchVisible
      ? [
          {
            label: "核对证据缺口",
            prompt: "请梳理当前文档的关键依据，区分原文陈述与推论，并指出仍需补充验证的上下文。",
          },
          {
            label: "整理核验清单",
            prompt: "请基于已核验的摘录输出结构化证据表，保留来源文件名与页码/行号定位。",
          },
        ]
      : obsWorkbenchVisible
        ? [
            {
              label: "检查缺测与基准面",
              prompt: "请检查当前会话的站点观测数据，汇总缺测时段、数据质量标记及垂直基准面差异。",
            },
          ]
        : [
            {
              label: "Explore architecture",
              prompt: "Map out the architecture, key modules, and entry points of this workspace.",
            },
            {
              label: "Review changes",
              prompt: "Review uncommitted changes for bugs, edge cases, and missing test coverage.",
            },
            {
              label: "Design a plan",
              prompt: "Outline a clear implementation plan before making any code edits.",
            },
          ];
  const projectName = meta.workspace?.replaceAll("\\", "/").split("/").filter(Boolean).pop();
  const projectOffline = Boolean(
    delivery && (connectionError || boot.error || ["stopped", "error"].includes(meta.codexStatus)),
  );
  const composerDisabled =
    readOnly ||
    projectOffline ||
    Boolean(delivery && !meta.workspaceSelected) ||
    sending ||
    permissionSaving ||
    ((!connected || meta.codexStatus !== "ready" || Boolean(sessionLoading)) && !demo);
  const queuedMessages = useMemo(
    () =>
      items.filter(
        (item): item is UserItem => item.type === "user_message" && item.delivery === "queued",
      ),
    [items],
  );
  const conversationItems = useMemo(
    () =>
      items.filter(
        (item) =>
          item.type !== "user_message" || !["queued", "sending"].includes(item.delivery || ""),
      ),
    [items],
  );
  const toggleQuickTheme = () => {
    const darkNow = document.documentElement.dataset.theme === "dark";
    changeTheme(darkNow ? "light" : "dark");
  };
  return (
    <div
      className={[
        "app-shell",
        sidebarCollapsed && "sidebar-collapsed",
        (sidebarResize.resizing || workbenchResize.resizing) && "sidebar-resizing",
        workbenchOpen && "workbench-open",
      ]
        .filter(Boolean)
        .join(" ")}
      data-delivery={delivery ? "" : undefined}
      data-workbench-domain={workbenchDomain || undefined}
      style={
        {
          "--sidebar-width": `${sidebarResize.width}px`,
          "--workbench-width": `${workbenchResize.width}px`,
          "--workbench-min-width": `${minWorkbenchWidth}px`,
          "--workbench-chat-min-width": `${minWorkbenchChatWidth}px`,
        } as CSSProperties
      }
    >
      {boot.active && !connectionError && !boot.error && !projectOffline && (
        <div className="boot-loading" role="status">
          <div className="boot-card">
            <span className="boot-spinner" />
            <div>
              <b>{boot.stage}</b>
              <small>
                {label("Loading models and recent sessions…", "正在加载模型和项目会话…")}
              </small>
            </div>
          </div>
        </div>
      )}
      {!boot.active && sessionLoading && !sessionLoading.silent && !projectOffline && (
        <div className="boot-loading session-loading" role="status" aria-live="polite">
          <div className="boot-card compact">
            <span className="boot-spinner" />
            <div>
              <b>{sessionLoading.label}</b>
            </div>
          </div>
        </div>
      )}
      <div className="desktop-sidebar" inert={projectOffline}>
        <Sidebar {...sidebarProps} onCollapse={() => setSidebarCollapsed(true)} />
        {!sidebarCollapsed && (
          <div className="sidebar-resize-handle" {...sidebarResize.handleProps} />
        )}
      </div>
      <section className="workspace-shell">
        <header className="workspace-header">
          <div className="header-leading">
            <button
              className="mobile-menu icon-button"
              disabled={projectOffline}
              aria-label={label("Open threads", "打开项目会话")}
              onClick={() => setSidebar(true)}
            >
              <Menu />
            </button>
            {sidebarCollapsed && (
              <button
                className="desktop-sidebar-open icon-button"
                aria-label={label("Open threads", "打开项目会话")}
                onClick={() => setSidebarCollapsed(false)}
              >
                <PanelLeftOpen />
              </button>
            )}
            <div className="thread-heading">
              <strong>{title}</strong>
              <span
                className={`thread-subtitle tone-${projectOffline ? "idle" : threadStatusTone}`}
              >
                <i className="thread-status-dot" aria-hidden="true" />
                {projectOffline
                  ? projectLabel("Disconnected", "连接中断")
                  : sending
                    ? active
                      ? label("Sending message…", "正在发送…")
                      : label("Creating session…", "正在创建会话…")
                    : queued
                      ? label("Waiting in queue", "正在排队")
                      : approvals.length
                        ? label("Waiting for approval", "等待审批")
                        : blockingQuestion
                          ? label("Waiting for your answer", "等待回答")
                          : running
                            ? label("Codex is working", "Codex 正在处理")
                            : delivery
                              ? projectName || projectLabel("Current project", "当前项目")
                              : meta.workspaceSelected
                                ? meta.workspace.split("/").filter(Boolean).pop()
                                : "Choose a workspace"}
              </span>
            </div>
          </div>
          <div className="header-actions">
            {sidebarEnabled && (
              <button
                ref={workbenchButton}
                className="header-button workbench-trigger"
                data-domain={workbenchDomain || undefined}
                aria-label="Workbench"
                aria-controls="workbench-sidebar"
                aria-expanded={workbenchOpen}
                onClick={() => {
                  setWorkbenchOpen(!workbenchOpen);
                  if (
                    !workbenchOpen &&
                    !workbench.frameActive &&
                    workbench.plugin?.id === "coastal-observatory"
                  )
                    setWorkbenchExpanded(true);
                }}
              >
                <PanelRightOpen />
                <span>Workbench</span>
                {workbenchOpen && <i className="workbench-live-dot" aria-hidden="true" />}
              </button>
            )}
            {active && (
              <button
                className="header-button"
                aria-label={label("Agents", "子任务")}
                disabled={
                  !demo && (!connected || meta.codexStatus !== "ready" || Boolean(sessionLoading))
                }
                onClick={() => setAgentsThread(active.id)}
              >
                <Bot />
                <span>{label("Agents", "子任务")}</span>
              </button>
            )}
            {diff && (
              <button
                className="header-button changes-button"
                aria-label={label("Changes", "改动")}
                onClick={() => setChanges(true)}
              >
                <GitCompareArrows />
                <span>{label("Changes", "改动")}</span>
              </button>
            )}
            <button
              className="header-button"
              aria-label={label("Files", "文件")}
              disabled={projectOffline || Boolean(delivery && !active && !meta.workspaceSelected)}
              onClick={() => {
                if (!active && !meta.workspaceSelected) {
                  setWorkspacePicker(true);
                  return;
                }
                setFileScope(active ? "thread" : "workspace");
                setFileTarget("");
                setFiles(true);
              }}
            >
              <FolderOpen />
              <span>{label("Files", "文件")}</span>
            </button>
            <button
              className="header-icon-button theme-quick-toggle"
              aria-label="Toggle color theme"
              title="Toggle light / dark theme"
              onClick={toggleQuickTheme}
            >
              <Sun className="theme-icon-sun" />
              <Moon className="theme-icon-moon" />
            </button>
            <button
              className="header-icon-button"
              aria-label={label("Settings", "设置")}
              onClick={() => setSettings(true)}
            >
              <Settings2 />
            </button>
          </div>
        </header>
        {(projectOffline || connectionError || boot.error) && (
          <div className="service-error" role="alert">
            <span>{projectOffline ? projectDisconnected : connectionError || boot.error}</span>
            {!delivery && (
              <button
                onClick={() => {
                  if (connectionError) retryConnection();
                  else {
                    setBoot({ active: true, stage: "Starting Codex", error: "" });
                    send({
                      type: meta.codexStatus === "stopped" ? "runtime.start" : "runtime.restart",
                    });
                  }
                }}
              >
                {connectionError ? "Retry connection" : "Start Codex"}
              </button>
            )}
          </div>
        )}
        {!demo &&
          standalone &&
          (!notificationPromptDismissed || Boolean(notifications.error)) &&
          (notifications.status !== "granted" || Boolean(notifications.error)) && (
            <div className="notification-prompt" role="status">
              <Bell aria-hidden="true" />
              <span>
                {notifications.error ||
                  {
                    default: "Get browser notifications for tasks, questions and approvals.",
                    denied:
                      "Notifications are blocked. Allow them in your browser's site settings.",
                    insecure: "Notifications require HTTPS or localhost.",
                    unsupported: "This browser does not support desktop notifications.",
                    granted: "Notifications are enabled.",
                  }[notifications.status]}
              </span>
              {notifications.status === "default" && (
                <button
                  className="notification-enable"
                  disabled={notifications.requesting}
                  onClick={() => void notifications.requestPermission()}
                >
                  {notifications.requesting ? "Waiting for permission…" : "Enable notifications"}
                </button>
              )}
              <button
                className="icon-button"
                aria-label="Dismiss notification reminder"
                onClick={() => {
                  setNotificationPromptDismissed(true);
                  notifications.clearError();
                }}
              >
                <X />
              </button>
            </div>
          )}
        <main
          className={`chat-main ${items.length === 0 ? "is-empty" : ""} ${oceanVisible ? "coastal-chat" : ""}`}
        >
          {recoveryError && (
            <div className="error-card" role="status">
              {recoveryError}
            </div>
          )}
          <Conversation
            projectOnly={Boolean(delivery)}
            {...(delivery ? projectWelcome : { emptyCopy, emptySuggestions })}
            onSelectSuggestion={(text) => {
              composer.current?.insertDraft(draftKey, text);
            }}
            items={conversationItems}
            threadId={active?.id || ""}
            activeTurnId={turnId}
            running={running}
            queued={queued}
            statusError={turnStatusError}
            retry={(id) => {
              const prompt = outgoing.current.get(id);
              if (prompt)
                setRestoreDraft({
                  ...prompt,
                  id: crypto.randomUUID(),
                  submissionId: prompt.state === "unknown" ? prompt.id : undefined,
                });
            }}
            scrollRequest={scrollRequest}
            workspace={meta.workspace}
            workspaceToken={meta.workspaceToken}
            sessionDirectory={
              active && meta.sessionFilesRoot ? `${meta.sessionFilesRoot}/${active.id}` : ""
            }
            inheritedDirectories={
              meta.sessionFilesRoot
                ? meta.sessionFileThreads
                    .filter((id) => id !== active?.id)
                    .map((id) => `${meta.sessionFilesRoot}/${id}`)
                : []
            }
            basePath={meta.basePath}
            hasEarlier={messageHistory.hasEarlier}
            loadingEarlier={messageHistory.loading}
            loadEarlier={() => {
              if (!active || messageHistory.loading) return;
              setMessageHistory((old) => ({ ...old, loading: true }));
              send({ type: "thread.history", threadId: active.id, before: messageHistory.cursor });
            }}
            openFile={openWorkspaceFile}
            branch={readOnly ? undefined : branchFrom}
            disabled={composerDisabled}
            answer={answerQuestion}
            implementPlan={() => sendTurn("Implement the proposed plan above.", [], "default")}
            revisePlan={() => {
              setMode("plan");
              setRestoreDraft({
                id: crypto.randomUUID(),
                threadId: active?.id || "",
                text: "Revise the plan: ",
                attachments: [],
              });
            }}
          />
          <Composer
            ref={composer}
            delivery={delivery}
            readOnly={readOnly}
            offline={projectOffline}
            placeholder={
              delivery
                ? projectLabel("Describe a task or add files…", "描述任务或添加文件…")
                : oceanVisible
                  ? "询问潮位、海况或观测异常…"
                  : undefined
            }
            draftKey={draftKey}
            mode={mode}
            onMode={setMode}
            pendingQuestions={questions.length}
            pendingApprovals={approvals.length}
            blockingQuestion={blockingQuestion}
            onAnswerQuestion={jumpToQuestion}
            onReviewApproval={() => approvals[0] && openInteraction(approvals[0].id)}
            running={running}
            sending={sending}
            queued={queued}
            allowQueue={!demo}
            queuedMessages={queuedMessages}
            cancelQueued={(messageId) => {
              if (active) void send({ type: "turn.cancelQueued", threadId: active.id, messageId });
            }}
            restoreDraft={restoreDraft}
            submissionReceipts={submissionReceipts}
            uploadLimit={meta.uploadLimits.attachments}
            disabled={composerDisabled}
            send={(text, attachments, submissionId) =>
              sendTurn(text, attachments, mode, submissionId)
            }
            stop={() => {
              if (active) send({ type: "turn.interrupt", threadId: active.id, turnId });
            }}
            models={models}
            model={model}
            effort={effort}
            permission={permission}
            permissionError={permissionError}
            workspace={meta.workspaceSelected ? meta.workspace : ""}
            onChooseWorkspace={standalone ? () => setWorkspacePicker(true) : undefined}
            threadUsage={threadUsage}
            compaction={compaction}
            onModel={setModel}
            onEffort={setEffort}
            onPermission={standalone ? (next) => void changePermission(next) : undefined}
          />
        </main>
      </section>
      {workbenchOpen && (
        <button
          className="workbench-backdrop"
          aria-label="Dismiss workbench"
          tabIndex={-1}
          onClick={closeWorkbench}
        />
      )}
      <WorkbenchSidebar
        open={workbenchOpen}
        expanded={workbenchExpanded}
        scope={draftKey}
        basePath={browserBasePath}
        items={conversationItems}
        workbench={workbench}
        resize={workbenchResize}
        demo={demo}
        disabled={composerDisabled || (demo && running)}
        sessionLoading={Boolean(sessionLoading)}
        close={closeWorkbench}
        reveal={() => setWorkbenchOpen(true)}
        toggleExpanded={() => setWorkbenchExpanded((current) => !current)}
        bindingRef={workbenchBinding}
        bridge={{
          documentLimit: meta.uploadLimits.files.maxFileBytes,
          ...(active &&
            !demo &&
            meta.sessionFilesRoot && {
              importDocument: async (file: File) => {
                if (sessionLoadingRef.current || activeRef.current?.id !== active.id)
                  throw new Error("The active session changed. Open the workbench again.");
                await sendFile(
                  file,
                  new URLSearchParams({
                    scope: "thread",
                    threadId: active.id,
                    name: file.name,
                    directory: "",
                  }),
                  () => {},
                );
                return {
                  path: file.name,
                  agentPath: `${meta.sessionFilesRoot}/${active.id}/${file.name}`,
                };
              },
              documentUrl: (path: string) =>
                `${browserBasePath === "/" ? "" : browserBasePath}/api/files/raw?${new URLSearchParams(
                  {
                    scope: "thread",
                    threadId: active.id,
                    path,
                  },
                )}`,
            }),
          insertDraft: (text) => {
            if (sessionLoadingRef.current || workbenchResize.resizing) return false;
            if (!composer.current?.insertDraft(draftKey, text)) return false;
            if (matchMedia(WORKBENCH_OVERLAY_QUERY).matches) setWorkbenchOpen(false);
            return true;
          },
        }}
      />
      {sidebar && !projectOffline && (
        <div
          className="drawer-layer sidebar-layer"
          onMouseDown={(event) => event.target === event.currentTarget && setSidebar(false)}
        >
          <Sidebar {...sidebarProps} onDismiss={() => setSidebar(false)} />
        </div>
      )}
      {files && (
        <FileDrawer
          key={`${meta.workspace}:${fileScope}:${fileScope === "thread" ? active?.id || "" : "project"}`}
          scope={fileScope}
          projectOnly={Boolean(delivery)}
          readOnly={readOnly}
          offline={projectOffline}
          chooseWorkspace={() => setWorkspacePicker(true)}
          onScopeChange={(scope) => {
            setFileTarget("");
            setFileScope(scope);
          }}
          sessionRoot={
            active && meta.sessionFilesRoot ? `${meta.sessionFilesRoot}/${active.id}` : ""
          }
          close={closeFiles}
          load={loadFiles}
          search={searchFiles}
          read={readFile}
          write={writeFile}
          upload={uploadFile}
          uploadLimit={meta.uploadLimits.files}
          create={createFile}
          remove={deleteFile}
          basePath={meta.basePath}
          workspace={meta.workspace}
          workspaceToken={meta.workspaceToken}
          threadId={active?.id}
          initialPath={fileTarget}
          onSaved={(path, before, after) => {
            if (fileScope === "workspace")
              setDiff((current) =>
                [current, editDiff(path, before, after)].filter(Boolean).join("\n"),
              );
          }}
        />
      )}
      {changes && <DiffDrawer diff={diff} close={() => setChanges(false)} />}
      {active &&
        !projectOffline &&
        agentsThread === active.id &&
        !currentApproval &&
        !workspacePicker && (
          <AgentsDrawer
            key={active.id}
            threadId={active.id}
            basePath={meta.basePath}
            close={() => setAgentsThread("")}
            demo={demo}
          />
        )}
      {currentApproval && !workspacePicker && (
        <ApprovalDialog
          key={`${active?.id}:${currentApproval.id}`}
          item={currentApproval}
          close={closeApproval}
          respond={(decision) => respondToApproval(currentApproval, decision)}
        />
      )}
      {workspacePicker && (
        <WorkspacePicker
          close={() => {
            setWorkspacePicker(false);
            setWorkspaceNotice("");
          }}
          load={loadWorkspaces}
          resolve={resolveWorkspace}
          select={chooseWorkspace}
          current={meta.workspaceSelected ? meta.workspace : ""}
          base={meta.workspaceBase}
          start={meta.workspaceStart}
          active={Boolean(active)}
          onSelectingChange={onWorkspaceSelectingChange}
          notice={workspaceNotice}
        />
      )}
      {settings && (
        <SettingsDrawer
          close={() => setSettings(false)}
          theme={theme}
          changeTheme={changeTheme}
          meta={meta}
          connected={(connected || demo) && !projectOffline}
          resources={resources}
          account={account}
          threadUsage={threadUsage}
          active={Boolean(active)}
          notifications={notifications}
          runtimeAction={standalone ? (action) => send({ type: `runtime.${action}` }) : undefined}
        />
      )}
    </div>
  );
}
