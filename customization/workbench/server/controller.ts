import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import v8 from "node:v8";
import {
  userInputRequest,
  validateAnswers,
  displayAnswers,
  type QuestionItem,
} from "./codex/user-input.js";
import type { UiItem } from "./codex/protocol.js";
import { adapt, approval } from "./codex/event-adapter.js";
import type { CodexClient } from "./codex/client.js";
import { AttachmentStore, type AttachmentSummary, type IncomingAttachment } from "./attachments.js";
import { stageProjectInputs } from "./project-inputs.js";
import { WorkspaceFs } from "./filesystem.js";
import type { EventHub } from "./event-hub.js";
import { HistoryReader, type HistoryEntry } from "./history.js";
import { TurnFiles } from "./turn-files.js";
import { TurnQueue } from "./turn-queue.js";
import { processTreeMemory } from "./resources.js";
import { listAgents, readAgentResult } from "./agents.js";
import type { PermissionPreset, WebUiSettings } from "./settings.js";
import { config, codexHome } from "./config.js";
import { defaultUploadLimits } from "./upload-limits.js";
import { WorkbenchTools } from "./workbench/tools.js";

const sourceKinds = [
  "cli",
  "vscode",
  "exec",
  "appServer",
  "subAgent",
  "subAgentReview",
  "subAgentCompact",
  "subAgentThreadSpawn",
  "subAgentOther",
  "unknown",
];
const threadPermissionSettings = (permission: PermissionPreset) =>
  config.delivery
    ? {
        model: config.delivery.model,
        cwd: "/work",
        runtimeWorkspaceRoots: ["/work"],
        approvalPolicy: "never",
        sandbox: "workspace-write",
      }
    : permission === "config"
      ? {}
      : permission === "full"
        ? { approvalPolicy: "never", approvalsReviewer: "user", sandbox: "danger-full-access" }
        : permission === "read-only"
          ? { approvalPolicy: "on-request", approvalsReviewer: "user", sandbox: "read-only" }
          : { approvalPolicy: "on-request", approvalsReviewer: "user", sandbox: "workspace-write" };
const turnPermissionSettings = (
  permission: PermissionPreset,
  cwd: string,
  sessionDirectory: string,
) =>
  permission === "config"
    ? {}
    : permission === "full"
      ? {
          approvalPolicy: "never",
          approvalsReviewer: "user",
          sandboxPolicy: { type: "dangerFullAccess" },
        }
      : permission === "read-only"
        ? {
            approvalPolicy: "on-request",
            approvalsReviewer: "user",
            sandboxPolicy: { type: "readOnly", networkAccess: false },
          }
        : {
            approvalPolicy: config.delivery ? "never" : "on-request",
            approvalsReviewer: "user",
            sandboxPolicy: {
              type: "workspaceWrite",
              writableRoots: config.delivery ? ["/work"] : [cwd, sessionDirectory],
              networkAccess: false,
              excludeTmpdirEnvVar: Boolean(config.delivery),
              excludeSlashTmp: Boolean(config.delivery),
            },
          };
const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));
const WEB_UI_CONTEXT_PREFIX = "[Codex Web thread files]";
const threadFileContext = (threadId: string, directory: string, attachmentPaths: string[]) =>
  `${WEB_UI_CONTEXT_PREFIX} Thread ID: ${threadId}. Absolute session files directory: ${JSON.stringify(directory)}.${attachmentPaths.length ? ` This turn's uploaded files: ${attachmentPaths.map((file) => JSON.stringify(file)).join(", ")}.` : ""}`;
const visibleUserText = (value: unknown) => {
  const text = String(value || "");
  const marker = text.indexOf(WEB_UI_CONTEXT_PREFIX);
  return marker < 0 ? text : text.slice(0, marker).trimEnd();
};
const timestampMs = (value: unknown) => {
  const number = Number(value);
  return Number.isFinite(number) && number > 0
    ? number < 1e12
      ? number * 1000
      : number
    : undefined;
};
const interruption = (turnId: string, timestamp?: number): UiItem => ({
  type: "status",
  id: "interrupted-" + turnId,
  turnId,
  title: "Turn interrupted",
  timestamp,
  tone: "warning",
});
const threadSummary = (thread: any) => {
  if (!thread || typeof thread !== "object") return thread;
  const { turns: _turns, ...summary } = thread;
  if (typeof summary.preview === "string") {
    summary.preview = visibleUserText(summary.preview);
    // Older app-server previews concatenated the first prompt with the
    // inline attachment contents and the private session directory.
    if (config.delivery)
      summary.preview = summary.preview
        .split(/Attached (?:binary )?file "[^"\r\n]+"(?::| \()/, 1)[0]
        .trimEnd();
  }
  return summary;
};

const legacyAttachment = (value: unknown): IncomingAttachment | null => {
  if (typeof value !== "string" || !value.startsWith('Attached file "')) return null;
  const marker = '":\n\n';
  const end = value.indexOf(marker, 15);
  if (end < 0) return null;
  const name = value.slice(15, end);
  return !name || name.length > 200
    ? null
    : { name, mime: "text/plain", kind: "text", data: value.slice(end + marker.length) };
};
const legacyMessage = (content: any[]) => {
  const text: string[] = [];
  const attachments: IncomingAttachment[] = [];
  for (const item of content) {
    if (item.type !== "text" || String(item.text || "").startsWith(WEB_UI_CONTEXT_PREFIX)) continue;
    const attachment = legacyAttachment(item.text);
    attachment ? attachments.push(attachment) : text.push(visibleUserText(item.text));
  }
  return { text: text.join("\n"), attachments };
};
const userMessage = (
  content: any[],
  stored?: { prompt: string; attachments: AttachmentSummary[] } | null,
) => ({
  text: visibleUserText(
    stored
      ? stored.prompt
      : content
          .filter(
            (item: any) =>
              item.type === "text" && !String(item.text || "").startsWith(WEB_UI_CONTEXT_PREFIX),
          )
          .map((item: any) => item.text)
          .join("\n"),
  ),
  attachments:
    stored?.attachments ||
    content
      .filter((item: any) => ["image", "localImage", "audio", "localAudio"].includes(item.type))
      .map((item: any, index: number) => ({
        id: item.id,
        name: item.path?.split("/").pop() || `Attachment ${index + 1}`,
        kind: item.type.toLowerCase().includes("audio") ? "audio" : "image",
        data: item.url?.startsWith("data:") ? item.url : undefined,
      })),
});
const codexAttachmentInput = (attachment: any, filePath: string) => {
  if (attachment.kind === "image") return { type: "image", url: attachment.dataUrl };
  if (attachment.kind === "audio") return { type: "audio", url: attachment.dataUrl };
  if (attachment.kind === "text")
    return {
      type: "text",
      text: `Attached file \"${attachment.name}\":\n\n${attachment.text || ""}`,
      text_elements: [],
    };
  return {
    type: "text",
    text: `Attached binary file \"${attachment.name}\" (${attachment.mime}, ${attachment.size} bytes) is available at ${filePath}. Read it with a workspace tool if its contents are needed; do not infer its contents from the filename.`,
    text_elements: [],
  };
};
const runningTurn = (thread: any) => {
  const turn = thread?.turns?.at(-1);
  const running =
    thread?.status?.type === "active" || (!thread?.status && turn?.status === "inProgress");
  return { running, turnId: running && turn?.status === "inProgress" ? turn.id : undefined };
};

export class CodexController {
  private readonly workspaceKey = crypto.randomBytes(32);
  private approvalGeneration = crypto.randomUUID();
  private pendingApprovals = new Map<string | number, { threadId?: string; item: any }>();
  private questions = new Map<
    string,
    { threadId: string; item: QuestionItem; responding?: boolean }
  >();
  private plans = new Map<string, { threadId: string; item: Extract<UiItem, { type: "plan" }> }>();
  private modes = new Map<string, "default" | "plan">();
  private models: any[] = [];
  private startedAt: number | null = null;
  private lastError = "";
  private busy = false;
  private activeThreadId = "";
  private activeTurns = new Map<string, string>();
  private runningThreads = new Set<string>();
  private history: HistoryReader;
  private queue: TurnQueue;
  readonly turnFiles?: TurnFiles;
  private resourceSample?: { at: number; value: any };
  private resourceRequest?: Promise<any>;
  private lifecycle?: Promise<any[]>;
  private historyRequests = 0;
  private agentRequests = 0;
  private historyTail: Promise<unknown> = Promise.resolve();
  private fileRequests = 0;
  private fileAncestors = new Map<string, string[]>();
  private stateRevision = 0;
  private queueRevision = 0;
  private stateRevisions = new Map<string, number>();
  private threadSummaries = new Map<string, { thread: any; archived: boolean; bytes: number }>();
  private summaryBytes = 0;
  private pendingSummaries = new Set<string>();
  private summaryTimer?: ReturnType<typeof setTimeout>;
  private summaryBusy = false;
  private summaryGeneration = 0;
  private stateChecks = new Map<string, Promise<any>>();
  readonly workbenchTools = new WorkbenchTools(
    config.workbenchDirectory,
    config.delivery ? path.join(codexHome, "web-ui") : undefined,
  );

  constructor(
    private codex: CodexClient,
    private fs: WorkspaceFs,
    private attachments: AttachmentStore,
    private events: EventHub,
    private meta: () => any,
    private settings: WebUiSettings,
  ) {
    this.history = new HistoryReader(codex);
    if (config.delivery) this.turnFiles = new TurnFiles(attachments, config.delivery.sha256);
    this.queue = new TurnQueue(
      (msg, cancelled) => this.startTurn(msg, cancelled),
      (message) => {
        this.events.push({ ...message, queueState: this.turnQueueState(message.threadId) });
        if (message.threadId) this.scheduleThreadSummary(message.threadId);
      },
      Math.max(1, Math.min(4, Math.floor(Number(process.env.CODEX_WEB_MAX_TURNS)) || 1)),
      8,
      () => [...this.runningThreads].filter((id) => !this.queue.hasActive(id)).length,
      (id) => this.runningThreads.has(id) || this.activeTurns.has(id),
    );
    codex.on("status", (status) => {
      if (status === "starting") this.approvalGeneration = crypto.randomUUID();
      if (status === "stopped" || status === "error") {
        this.workbenchTools.reset();
        this.summaryGeneration++;
        clearTimeout(this.summaryTimer);
        this.summaryTimer = undefined;
        this.pendingSummaries.clear();
        this.threadSummaries.clear();
        this.summaryBytes = 0;
        this.runningThreads.clear();
        this.activeTurns.clear();
        for (const id of this.pendingApprovals.keys()) this.expireApproval(id);
        this.expireQuestions();
        this.busy = false;
        this.startedAt = null;
        this.turnFiles?.reset();
        void this.queue.reset();
      }
      if (status === "ready") {
        this.startedAt ||= Date.now();
        this.lastError = "";
      }
      this.events.push({ type: "status", codexStatus: status, runtime: this.runtime() });
    });
    codex.on("message", (message) => {
      const threadId = message.params?.threadId;
      const eventTurnId = message.params?.turn?.id || message.params?.turnId;
      let startedMessageId: string | undefined;
      const currentTurnId = this.activeTurns.get(threadId) || this.queue.status(threadId)?.turnId;
      // A delayed terminal event from the preceding turn cannot finish a newer one.
      if (
        threadId &&
        (message.method === "turn/completed" || message.method === "error") &&
        currentTurnId &&
        eventTurnId &&
        currentTurnId !== eventTurnId
      )
        return;
      if (
        threadId &&
        ["turn/started", "turn/completed", "error", "thread/status/changed"].includes(
          message.method,
        )
      ) {
        this.stateRevisions.delete(threadId);
        this.stateRevisions.set(threadId, ++this.stateRevision);
        while (this.stateRevisions.size > 256)
          this.stateRevisions.delete(this.stateRevisions.keys().next().value!);
      }
      if (threadId && eventTurnId && message.method === "item/completed")
        this.turnFiles?.observe(threadId, eventTurnId, message.params.item);
      if (threadId && message.method === "turn/started") {
        this.runningThreads.add(threadId);
        if (eventTurnId) {
          this.activeTurns.set(threadId, eventTurnId);
          this.turnFiles?.started(threadId, eventTurnId);
          startedMessageId = this.queue.started(threadId, eventTurnId);
        }
        const plan = this.plans.get(threadId);
        if (plan?.item.ready) {
          plan.item = { ...plan.item, ready: false };
          this.events.push({ type: "items", threadId, items: [plan.item] });
        }
      }
      if (
        threadId &&
        (message.method === "turn/completed" ||
          (message.method === "error" && !message.params?.willRetry && eventTurnId))
      ) {
        this.workbenchTools.end(threadId);
        this.runningThreads.delete(threadId);
        this.activeTurns.delete(threadId);
        if (eventTurnId) {
          this.turnFiles?.finish(
            threadId,
            eventTurnId,
            message.method === "turn/completed" && message.params.turn?.status === "completed",
          );
          this.queue.completed(threadId, eventTurnId);
        }
      }
      if (threadId && message.method === "thread/status/changed") {
        if (message.params?.status?.type === "active") this.runningThreads.add(threadId);
        else {
          // idle has no turn ID. Verify it before releasing a slot or publishing
          // an idle state, since it may have been delayed past a new turn/start.
          void this.reconcileThread(threadId).catch(() => {});
        }
      }
      if (threadId && message.method === "error" && !message.params?.willRetry && !eventTurnId)
        void this.reconcileThread(threadId).catch(() => {});
      this.busy = this.runningThreads.size > 0;
      if (
        threadId &&
        [
          "turn/started",
          "turn/completed",
          "thread/status/changed",
          "thread/name/updated",
          "error",
        ].includes(message.method)
      )
        this.scheduleThreadSummary(threadId);
      if (message.method === "item/tool/call" && message.id !== undefined) {
        const generation = this.approvalGeneration;
        const id = message.id;
        const { tool, arguments: args } = message.params || {};
        const respond = (reply: { ok: boolean; value: unknown }) => {
          if (generation === this.approvalGeneration && this.codex.status === "ready")
            this.codex.respond(id, {
              success: reply.ok,
              contentItems: [{ type: "inputText", text: JSON.stringify(reply.value ?? null) }],
            });
        };
        if (!threadId || !eventTurnId || this.activeTurns.get(threadId) !== eventTurnId)
          respond({ ok: false, value: "当前工具调用的 Codex 会话已结束。" });
        else {
          void this.workbenchTools
            .call(threadId, tool, args)
            .catch(() => ({ ok: false, value: "工作台工具调用失败，执行结果未确认。" }))
            .then(respond)
            .catch(() => {});
        }
        return;
      }
      const question = userInputRequest(message);
      if (question && threadId) {
        this.rememberQuestion(threadId, question);
        this.events.push({ type: "items", threadId, items: [question] });
        return;
      }
      if (message.method === "serverRequest/resolved") {
        const approval = this.pendingApprovals.get(message.params?.requestId);
        if (approval && (!threadId || approval.threadId === threadId))
          this.expireApproval(message.params?.requestId);
        for (const entry of this.questions.values())
          if (
            entry.threadId === threadId &&
            entry.item.requestId === message.params?.requestId &&
            entry.item.status === "pending" &&
            !entry.responding
          )
            this.expireQuestion(entry);
      }
      if (
        threadId &&
        (message.method === "turn/completed" ||
          (message.method === "error" && !message.params?.willRetry))
      ) {
        const interrupted =
          message.method === "error" ||
          ["failed", "interrupted"].includes(message.params?.turn?.status);
        for (const entry of this.questions.values())
          if (
            entry.threadId === threadId &&
            entry.item.status === "pending" &&
            (interrupted || (entry.item.source === "request" && entry.item.blocking))
          )
            this.expireQuestion(entry);
        const plan = this.plans.get(threadId);
        if (plan && plan.item.turnId === (message.params?.turn?.id || message.params?.turnId)) {
          plan.item = {
            ...plan.item,
            streaming: false,
            ready: message.params?.turn?.status === "completed",
          };
          this.events.push({ type: "items", threadId, items: [plan.item] });
        }
      }
      if (message.method === "thread/settings/updated" && threadId) {
        this.modes.set(
          threadId,
          message.params?.threadSettings?.collaborationMode?.mode === "plan" ? "plan" : "default",
        );
      }
      const request = approval(message);
      if (request) {
        request.id = `${this.approvalGeneration}:${request.id}`;
        this.pendingApprovals.set(request.requestId, {
          threadId: message.params?.threadId,
          item: request,
        });
        this.events.push({ type: "items", threadId: message.params?.threadId, items: [request] });
        return;
      }
      if (
        message.method === "turn/completed" ||
        (message.method === "error" && !message.params?.willRetry)
      )
        for (const [id, entry] of this.pendingApprovals)
          if (entry.threadId === message.params?.threadId) this.expireApproval(id);
      const event = adapt(message);
      if (event) {
        if (
          (message.method === "thread/status/changed" &&
            message.params?.status?.type !== "active") ||
          (message.method === "error" && !eventTurnId)
        ) {
          delete event.threadStatus;
          delete event.running;
        }
        if (message.method === "turn/started" || message.method === "turn/completed") {
          const turn = message.params?.turn;
          event.turnStartedAt = timestampMs(
            turn?.startedAtMs ?? turn?.startedAt ?? message.params?.startedAtMs,
          );
          if (message.method === "turn/started") event.turnStartedAt ||= Date.now();
          else
            event.turnCompletedAt =
              timestampMs(
                turn?.completedAtMs ?? turn?.completedAt ?? message.params?.completedAtMs,
              ) || Date.now();
          if (typeof turn?.durationMs === "number") event.turnDurationMs = turn.durationMs;
          if (config.delivery && turn?.status === "interrupted" && turn.id)
            event.items = [...(event.items || []), interruption(turn.id, event.turnCompletedAt)];
        }
        if (event.items) {
          const timestamp =
            timestampMs(message.params?.completedAtMs ?? message.params?.startedAtMs) || Date.now();
          const turnId = event.turnId || message.params?.turnId || message.params?.turn?.id;
          event.items = event.items.map((item) => {
            const timed = {
              ...item,
              timestamp: item.timestamp || timestamp,
              ...(turnId ? { turnId: item.turnId || turnId } : {}),
            };
            if (threadId && timed.type === "question") {
              const previous = this.questions.get(timed.id);
              if (previous) return previous.item;
              this.rememberQuestion(threadId, timed);
            }
            if (threadId && timed.type === "plan") this.rememberPlan(threadId, timed);
            return timed;
          });
        }
        this.events.push({
          type: "event",
          ...event,
          ...(threadId && (typeof event.running === "boolean" || event.threadStatus)
            ? { queueState: this.turnQueueState(threadId) }
            : {}),
          ...(startedMessageId && { messageId: startedMessageId }),
        });
      }
    });
  }

  private turnQueueState(threadId: string) {
    const job = this.queue.status(threadId);
    return {
      instance: this.events.instance,
      version: ++this.queueRevision,
      waiting: this.queue.waiting(threadId),
      running: this.runningThreads.has(threadId) || Boolean(job?.unconfirmed),
      turnId: this.activeTurns.get(threadId),
    };
  }

  private expireApproval(id: string | number) {
    const entry = this.pendingApprovals.get(id);
    if (!entry) return;
    this.pendingApprovals.delete(id);
    if (entry.threadId)
      this.events.push({
        type: "items",
        threadId: entry.threadId,
        items: [{ ...entry.item, status: "expired" }],
      });
  }

  private pendingInteractions() {
    return [
      ...[...this.pendingApprovals.values()]
        .filter((entry) => entry.threadId)
        .map((entry) => ({ threadId: entry.threadId, id: entry.item.id, type: "approval" })),
      ...[...this.questions.values()]
        .filter((entry) => entry.item.status === "pending")
        .map((entry) => ({ threadId: entry.threadId, id: entry.item.id, type: "question" })),
    ];
  }

  private rememberQuestion(threadId: string, item: QuestionItem) {
    this.questions.set(item.id, { threadId, item });
    // Retain a small answer journal for refresh/reconnect without keeping entire histories.
    let bytes = 0;
    for (const [id, entry] of [...this.questions].reverse()) {
      bytes += Buffer.byteLength(JSON.stringify(entry.item));
      if (entry.item.status !== "pending" && (bytes > 1024 * 1024 || this.questions.size > 128))
        this.questions.delete(id);
    }
  }

  private rememberPlan(threadId: string, item: Extract<UiItem, { type: "plan" }>) {
    const previous = this.plans.get(threadId)?.item;
    const plan =
      item.delta && previous?.id === item.id
        ? { ...item, text: (previous.text + item.text).slice(-262144), delta: false }
        : item;
    this.plans.delete(threadId);
    this.plans.set(threadId, { threadId, item: plan });
    let bytes = 0;
    for (const [id, entry] of [...this.plans].reverse()) {
      bytes += entry.item.text.length * 2;
      if (bytes > 2 * 1024 * 1024 || this.plans.size > 128) this.plans.delete(id);
    }
  }

  private expireQuestion(entry: { threadId: string; item: QuestionItem }) {
    entry.item = { ...entry.item, status: "expired" };
    this.events.push({ type: "items", threadId: entry.threadId, items: [entry.item] });
  }
  private expireQuestions() {
    for (const entry of this.questions.values())
      if (entry.item.status === "pending") this.expireQuestion(entry);
    for (const entry of this.plans.values())
      if (entry.item.streaming) {
        entry.item = { ...entry.item, streaming: false, ready: false };
        this.events.push({ type: "items", threadId: entry.threadId, items: [entry.item] });
      }
  }

  runtime() {
    return {
      status: this.codex.status,
      pid: this.codex.pid || null,
      busy: this.busy || this.queue.size > 0,
      queued: this.queue.queued,
      maxConcurrentTurns: this.queue.concurrency,
      startedAt: this.startedAt,
      lastError: this.lastError,
    };
  }

  async start() {
    try {
      await this.codex.ensureStarted();
      this.startedAt = Date.now();
    } catch (error) {
      this.lastError = errorMessage(error);
      throw error;
    }
  }

  async bootstrap() {
    if (this.codex.status !== "ready")
      return {
        ready: false,
        stage: this.codex.status === "error" ? "error" : "starting",
        eventCursor: this.events.current,
        eventInstance: this.events.instance,
        settings: this.settings.snapshot,
        runtime: this.runtime(),
        meta: { ...this.defaultWorkspaceMeta(), codexStatus: this.codex.status },
      };
    const eventCursor = this.events.current;
    const [modelResult, threadResult, defaults] = await Promise.all([
      this.models.length ? Promise.resolve({ data: this.models }) : this.listModels(),
      this.listThreads(false, null),
      this.readModelDefaults(this.fs.isSelected ? this.fs.path : undefined),
    ]);
    this.models = modelResult.data || this.models;
    return {
      ready: true,
      stage: "ready",
      eventCursor,
      eventInstance: this.events.instance,
      runtime: this.runtime(),
      pendingInteractions: this.pendingInteractions(),
      meta: { ...this.defaultWorkspaceMeta(), codexStatus: this.codex.status },
      models: this.models,
      settings: this.settings.snapshot,
      ...defaults,
      threads: (threadResult.data || []).map((thread: any) => ({
        ...threadSummary(thread),
        queued: this.queue.waiting(thread.id) > 0,
      })),
      nextCursor: threadResult.nextCursor || null,
    };
  }

  private async listModels() {
    if (!config.delivery)
      return this.codex.request("model/list", { limit: 50, includeHidden: false });
    const { model } = config.delivery;
    return {
      data: [
        {
          id: model,
          model,
          displayName: model,
          isDefault: true,
          supportedReasoningEfforts: [],
          defaultReasoningEffort: "",
        },
      ],
    };
  }

  private async readModelDefaults(cwd?: string) {
    if (config.delivery) return { defaultModel: config.delivery.model, defaultEffort: "" };
    try {
      const result = await this.codex.request("config/read", {
        includeLayers: false,
        ...(cwd ? { cwd } : {}),
      });
      return {
        defaultModel: String(result?.config?.model || ""),
        defaultEffort: String(result?.config?.model_reasoning_effort || ""),
      };
    } catch {
      return { defaultModel: "", defaultEffort: "" };
    }
  }

  private async applyConfiguredPermission(threadId: string, cwd: string, sessionDirectory: string) {
    const result = await this.codex.request("config/read", { includeLayers: false, cwd });
    const config = result?.config || {};
    const profile = config.default_permissions ?? config.defaultPermissions;
    const approvalPolicy = config.approval_policy ?? config.approvalPolicy ?? "on-request";
    const approvalsReviewer = config.approvals_reviewer ?? config.approvalsReviewer ?? "user";
    if (typeof profile === "string" && profile) {
      await this.codex.request("thread/settings/update", {
        threadId,
        permissions: profile,
        approvalPolicy,
        approvalsReviewer,
      });
      return;
    }
    const mode = config.sandbox_mode ?? config.sandboxMode ?? "workspace-write";
    const workspaceWrite = config.sandbox_workspace_write ?? config.sandboxWorkspaceWrite ?? {};
    const roots = Array.isArray(workspaceWrite.writable_roots ?? workspaceWrite.writableRoots)
      ? (workspaceWrite.writable_roots ?? workspaceWrite.writableRoots)
      : [];
    const sandboxPolicy =
      mode === "danger-full-access"
        ? { type: "dangerFullAccess" }
        : mode === "read-only"
          ? { type: "readOnly", networkAccess: false }
          : {
              type: "workspaceWrite",
              writableRoots: [...new Set([cwd, sessionDirectory, ...roots])],
              networkAccess: workspaceWrite.network_access ?? workspaceWrite.networkAccess ?? false,
              excludeTmpdirEnvVar:
                workspaceWrite.exclude_tmpdir_env_var ??
                workspaceWrite.excludeTmpdirEnvVar ??
                false,
              excludeSlashTmp:
                workspaceWrite.exclude_slash_tmp ?? workspaceWrite.excludeSlashTmp ?? false,
            };
    await this.codex.request("thread/settings/update", {
      threadId,
      approvalPolicy,
      approvalsReviewer,
      sandboxPolicy,
    });
  }

  private async listThreads(archived: boolean, cursor: string | null) {
    const since = this.stateRevision;
    const result = await this.codex.request("thread/list", {
      limit: 50,
      cursor,
      sortKey: "updated_at",
      sortDirection: "desc",
      archived,
      sourceKinds,
    });
    for (const thread of result.data || []) {
      if ((this.stateRevisions.get(thread.id) || 0) > since) {
        thread.status = { type: this.runningThreads.has(thread.id) ? "active" : "idle" };
        continue;
      }
      if (thread.status?.type === "active") this.runningThreads.add(thread.id);
      else if (thread.status) {
        this.runningThreads.delete(thread.id);
        this.activeTurns.delete(thread.id);
      }
    }
    this.busy = this.runningThreads.size > 0;
    this.queue.pump();
    for (const thread of result.data || []) this.rememberThread(thread.id, thread, archived);
    return result;
  }

  private rememberThread(id: string, thread: any, archived: boolean) {
    const summary = thread
      ? { ...threadSummary(thread), queued: this.queue.waiting(id) > 0 }
      : null;
    const bytes = Buffer.byteLength(JSON.stringify(summary), "utf8");
    this.summaryBytes -= this.threadSummaries.get(id)?.bytes || 0;
    this.threadSummaries.delete(id);
    this.threadSummaries.set(id, { thread: summary, archived, bytes });
    this.summaryBytes += bytes;
    while (this.threadSummaries.size > 256 || this.summaryBytes > 2 * 1024 * 1024) {
      const oldest = this.threadSummaries.keys().next().value!;
      this.summaryBytes -= this.threadSummaries.get(oldest)!.bytes;
      this.threadSummaries.delete(oldest);
    }
    return summary;
  }

  private scheduleThreadSummary(threadId: string) {
    if (this.codex.status !== "ready" || this.threadSummaries.get(threadId)?.thread === null)
      return;
    if (this.pendingSummaries.size < 128) this.pendingSummaries.add(threadId);
    if (this.summaryBusy || this.summaryTimer || !this.pendingSummaries.size) return;
    this.summaryTimer = setTimeout(() => {
      this.summaryTimer = undefined;
      void this.refreshThreadSummary();
    }, 150);
    this.summaryTimer.unref();
  }

  private async refreshThreadSummary() {
    const threadId = this.pendingSummaries.values().next().value;
    if (!threadId) return;
    this.pendingSummaries.delete(threadId);
    const previous = this.threadSummaries.get(threadId);
    const generation = this.summaryGeneration;
    const since = this.stateRevision;
    this.summaryBusy = true;
    try {
      if (this.codex.status !== "ready" || previous?.thread === null) return;
      const result = await this.codex.request("thread/read", { threadId, includeTurns: false });
      if (!result.thread?.id) return;
      // A later list response or mutation already supplied a newer summary.
      if (generation !== this.summaryGeneration || this.threadSummaries.get(threadId) !== previous)
        return;
      const thread = threadSummary(result.thread);
      if ((this.stateRevisions.get(threadId) || 0) > since)
        thread.status = { type: this.runningThreads.has(threadId) ? "active" : "idle" };
      const archived = previous?.archived || false;
      this.events.push({
        type: "thread.changed",
        thread: this.rememberThread(threadId, thread, archived),
        archived,
      });
    } catch {
      // A disappearing thread or stopped runtime must not interrupt other event delivery.
    } finally {
      this.summaryBusy = false;
      const next = this.pendingSummaries.values().next().value;
      if (next) this.scheduleThreadSummary(next);
    }
  }

  private async threadItems(thread: any, rawItems: HistoryEntry[]) {
    const result: any[] = [];
    const sources: string[] = [];
    const seen = new Set<string>([thread.id]);
    let parent = thread.forkedFromId;
    while (parent && !seen.has(parent) && sources.length < 64) {
      seen.add(parent);
      if (!config.delivery) sources.push(parent);
      try {
        const source = (
          await this.codex.request("thread/read", { threadId: parent, includeTurns: false })
        ).thread;
        if (config.delivery) sources.push(parent);
        this.attachments.registerThread(parent);
        try {
          const scope = await this.fs.scoped(source.cwd);
          this.attachments.bindThread(parent, scope.path);
        } catch {
          /* Managed session files remain available without the old project. */
        }
        parent = source.forkedFromId;
      } catch {
        break;
      }
    }
    this.fileAncestors.set(thread.id, sources);
    for (const [index, { turn, item, startedAtMs, completedAtMs }] of rawItems.entries()) {
      if (item.type === "userMessage") {
        let attachmentThreadId = thread.id;
        let stored = await this.attachments.load(thread.id, item.id, turn.id);
        if (!stored)
          for (const source of sources) {
            stored = await this.attachments.load(source, item.id, turn.id);
            if (stored) {
              attachmentThreadId = source;
              break;
            }
          }
        if (!stored && !thread.deliveryReadOnly) {
          const legacy = legacyMessage(item.content || []);
          if (legacy.attachments.length)
            try {
              stored = await this.attachments.save(
                thread.id,
                item.id,
                legacy.text,
                legacy.attachments,
                defaultUploadLimits.attachments,
              );
              await this.attachments.setTurnId(thread.id, item.id, turn.id);
            } catch {
              /* keep original */
            }
        }
        result.push({
          type: "user_message",
          id: item.id,
          turnId: turn.id,
          timestamp: timestampMs(startedAtMs ?? turn.startedAt),
          turnStartedAt: timestampMs(turn.startedAt),
          turnCompletedAt: timestampMs(turn.completedAt),
          turnDurationMs: turn.durationMs ?? undefined,
          ...userMessage(item.content || [], stored),
          ...(stored ? { attachmentThreadId } : {}),
        });
      } else {
        const mapped = adapt({
          method: "item/completed",
          params: { threadId: thread.id, turnId: turn.id, item },
        });
        const timestamp = timestampMs(
          completedAtMs ?? startedAtMs ?? turn.completedAt ?? turn.startedAt,
        );
        result.push(
          ...(mapped?.items || []).map((entry) => ({
            ...entry,
            ...(entry.type === "question" ? { status: "expired" as const } : {}),
            turnId: turn.id,
            timestamp,
            turnStartedAt: timestampMs(turn.startedAt),
            turnCompletedAt: timestampMs(turn.completedAt),
            turnDurationMs: turn.durationMs ?? undefined,
          })),
        );
      }
      if (
        config.delivery &&
        turn.status === "interrupted" &&
        rawItems[index + 1]?.turn.id !== turn.id
      )
        result.push(
          interruption(turn.id, timestampMs(turn.completedAt ?? completedAtMs ?? turn.startedAt)),
        );
    }
    return result;
  }

  private workspaceToken(workspace: string) {
    const value = Buffer.from(workspace).toString("base64url");
    const signature = crypto
      .createHmac("sha256", this.workspaceKey)
      .update(value)
      .digest("base64url");
    return `${value}.${signature}`;
  }

  private tokenWorkspace(token?: string) {
    if (!token || token.length > 8192) throw new Error("Choose a workspace first");
    const [value, signature, extra] = token.split(".");
    if (!value || !signature || extra) throw new Error("Invalid workspace selection");
    const expected = crypto.createHmac("sha256", this.workspaceKey).update(value).digest();
    const actual = Buffer.from(signature, "base64url");
    if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected))
      throw new Error("Workspace selection expired; choose the folder again");
    return Buffer.from(value, "base64url").toString("utf8");
  }

  private defaultWorkspaceMeta() {
    return {
      ...this.meta(),
      workspaceToken: this.fs.isSelected ? this.workspaceToken(this.fs.path) : "",
    };
  }

  async workspaceFor(msg: { threadId?: string; workspaceToken?: string }) {
    const cwd = msg.threadId
      ? this.attachments.workspaceFor(msg.threadId)
      : this.tokenWorkspace(msg.workspaceToken);
    if (!cwd) throw new Error("Workspace is unavailable; reopen the session or choose a folder");
    return this.fs.scoped(cwd);
  }

  private ensureWritable(threadId?: string) {
    if (config.delivery && threadId && this.codex.isReadOnly(threadId))
      throw new Error("旧版会话的文件路径已变更，仅供查看。请新建会话。");
  }

  async filesFor(
    msg: { scope?: string; threadId?: string; workspaceToken?: string },
    writing = false,
  ) {
    if (writing) this.ensureWritable(msg.threadId);
    if (!msg.scope || msg.scope === "workspace") return this.workspaceFor(msg);
    if (msg.scope !== "thread") throw new Error("Unknown file scope");
    const directory = await this.attachments.directoryFor(msg.threadId || "");
    const scope = new WorkspaceFs(directory, true, true);
    await scope.init();
    return scope;
  }

  async downloadFor(msg: {
    path: string;
    scope?: string;
    threadId?: string;
    workspaceToken?: string;
  }) {
    if (msg.scope !== "local") return (await this.filesFor(msg)).download(msg.path);
    if (config.delivery) throw new Error("Local downloads are disabled for this project");
    if (!this.attachments.hasThread(msg.threadId || ""))
      throw new Error("Reopen the session before downloading this local file");
    if (!path.isAbsolute(msg.path))
      throw new Error(
        /^[a-z]:[\\/]/i.test(msg.path)
          ? "This Windows file path is not accessible from this server. The file must be on the machine running Codex Web UI."
          : "Expected an absolute file path on the machine running Codex Web UI",
      );
    const file = await fs.realpath(msg.path);
    const scope = await this.fs.scoped(path.dirname(file));
    return scope.download(path.basename(file));
  }

  private workspaceMeta(scope: WorkspaceFs) {
    return {
      ...this.defaultWorkspaceMeta(),
      workspace: scope.path,
      workspaceBase: scope.basePath,
      workspaceStart: scope.browseStart,
      workspaceSelected: true,
      workspaceToken: this.workspaceToken(scope.path),
    };
  }

  private async threadPage(thread: any, cursor?: string) {
    const page = await this.history.read(thread, cursor);
    const eventCursor = this.events.current;
    return {
      items: await this.threadItems(thread, page.entries),
      historyCursor: page.cursor,
      hasEarlier: Boolean(page.cursor),
      eventCursor,
    };
  }

  private reconcileThread(threadId: string): Promise<any> {
    const existing = this.stateChecks.get(threadId);
    if (existing) return existing;
    if (this.codex.status !== "ready") return Promise.reject(new Error("Codex is not ready"));
    if (this.stateChecks.size >= 4)
      return Promise.reject(new Error("Status checks are busy; retry shortly"));
    const revision = this.stateRevisions.get(threadId);
    const generation = this.summaryGeneration;
    const job = this.queue.status(threadId);
    const work = (async () => {
      const [read, turns] = await Promise.all([
        this.codex.request("thread/read", { threadId, includeTurns: false }),
        this.codex.request("thread/turns/list", {
          threadId,
          limit: 1,
          sortDirection: "desc",
          itemsView: "notLoaded",
        }),
      ]);
      if (!read.thread?.id || !Array.isArray(turns.data))
        throw new Error("Invalid turn status response");
      if (
        generation !== this.summaryGeneration ||
        revision !== this.stateRevisions.get(threadId) ||
        job?.messageId !== this.queue.status(threadId)?.messageId ||
        job?.turnId !== this.queue.status(threadId)?.turnId
      )
        return { type: "turn.status", threadId, stale: true };
      const latest = turns.data[0];
      const terminal = latest && ["completed", "failed", "interrupted"].includes(latest.status);
      const running = read.thread.status?.type === "active" || latest?.status === "inProgress";
      if (!running && ((latest && !terminal) || (!terminal && read.thread.status?.type !== "idle")))
        throw new Error("The current turn state could not be verified");
      if (!running && job?.turnId && latest?.id !== job.turnId)
        throw new Error("The queued turn state could not be verified");
      if (running) {
        this.runningThreads.add(threadId);
        if (latest?.status === "inProgress") {
          this.activeTurns.set(threadId, latest.id);
          if (latest.clientUserMessageId === job?.messageId)
            this.queue.started(threadId, latest.id);
        }
      } else {
        this.runningThreads.delete(threadId);
        this.activeTurns.delete(threadId);
        if (terminal && (latest.id === job?.turnId || !this.queue.hasActive(threadId)))
          this.workbenchTools.end(threadId);
        if (terminal) {
          this.turnFiles?.finish(threadId, latest.id, latest.status === "completed");
          this.queue.completed(threadId, latest.id, job?.messageId);
        } else this.queue.pump();
      }
      this.busy = this.runningThreads.size > 0;
      const pending = this.queue.status(threadId);
      this.stateRevisions.delete(threadId);
      this.stateRevisions.set(threadId, ++this.stateRevision);
      while (this.stateRevisions.size > 256)
        this.stateRevisions.delete(this.stateRevisions.keys().next().value!);
      const state = {
        type: "turn.status",
        threadId,
        running,
        queued: pending?.queued || false,
        unconfirmed: pending?.unconfirmed || false,
        messageId: pending?.messageId || job?.messageId,
        turnId: this.activeTurns.get(threadId),
        completedTurnId: !running && terminal ? latest.id : undefined,
        queueState: this.turnQueueState(threadId),
      };
      this.events.push(state);
      return state;
    })();
    this.stateChecks.set(threadId, work);
    void work
      .finally(() => {
        if (this.stateChecks.get(threadId) === work) this.stateChecks.delete(threadId);
      })
      .catch(() => {});
    return work;
  }

  private async activate(result: any, since: number) {
    const thread = result.thread;
    const previousSummary = this.threadSummaries.get(thread.id);
    this.activeThreadId = thread.id;
    this.modes.set(thread.id, result.collaborationMode?.mode === "plan" ? "plan" : "default");
    this.attachments.registerThread(thread.id);
    if ((this.stateRevisions.get(thread.id) || 0) <= since) {
      const turn = runningTurn(thread);
      if (turn.running) this.runningThreads.add(thread.id);
      else {
        this.runningThreads.delete(thread.id);
        this.activeTurns.delete(thread.id);
      }
      if (turn.turnId) this.activeTurns.set(thread.id, turn.turnId);
    }
    let workspace: any;
    try {
      const scope = await this.fs.scoped(thread.cwd);
      this.attachments.bindThread(thread.id, scope.path);
      if (!config.delivery && thread.forkedFromId)
        this.attachments.bindThread(thread.forkedFromId, scope.path);
      workspace = this.workspaceMeta(scope);
    } catch (error) {
      if (config.delivery) throw error;
      workspace = {
        ...this.meta(),
        workspace: "",
        workspaceSelected: false,
        workspaceToken: "",
        error: errorMessage(error),
      };
    }
    const [page, defaults] = await Promise.all([
      this.threadPage(thread),
      this.readModelDefaults(thread.cwd),
    ]);
    workspace = {
      ...workspace,
      sessionFileThreads: [thread.id, ...(this.fileAncestors.get(thread.id) || [])],
    };
    const previews = this.queue.previews(thread.id);
    if (!this.runningThreads.has(thread.id) && this.modes.get(thread.id) === "plan") {
      const plan = [...page.items].reverse().find((item) => item.type === "plan");
      const cached = this.plans.get(thread.id)?.item;
      if (plan && (cached?.id !== plan.id || !cached?.ready))
        try {
          const latest = await this.codex.request("thread/turns/list", {
            threadId: thread.id,
            limit: 1,
            sortDirection: "desc",
          });
          if (
            !this.runningThreads.has(thread.id) &&
            latest.data?.[0]?.id === plan.turnId &&
            latest.data[0].status === "completed"
          )
            this.rememberPlan(thread.id, { ...plan, ready: true });
        } catch {
          /* The saved plan remains readable on older app-server versions. */
        }
    }
    const pageTurns = new Set(page.items.map((item) => item.turnId));
    const interactions = [...this.questions.values()]
      .filter(
        (entry) =>
          entry.threadId === thread.id &&
          (entry.item.status === "pending" || pageTurns.has(entry.item.turnId)),
      )
      .map((entry) => entry.item);
    const cachedPlan = this.plans.get(thread.id)?.item;
    const plan =
      cachedPlan && (cachedPlan.ready || cachedPlan.streaming || pageTurns.has(cachedPlan.turnId))
        ? cachedPlan
        : undefined;
    const merged = new Map(page.items.map((item) => [item.id, item]));
    for (const item of [...interactions, ...(plan ? [plan] : [])]) merged.set(item.id, item);
    const pending = [...this.pendingApprovals.values()]
      .filter((entry) => entry.threadId === thread.id)
      .map((entry) => entry.item);
    this.busy = this.runningThreads.size > 0;
    const currentSummary = this.threadSummaries.get(thread.id);
    const summary = {
      ...thread,
      ...(currentSummary !== previousSummary ? currentSummary?.thread : {}),
      status: {
        ...(typeof thread.status === "object" ? thread.status : {}),
        type: this.runningThreads.has(thread.id) ? "active" : "idle",
      },
    };
    return {
      type: "thread.active",
      thread: this.rememberThread(thread.id, summary, false),
      settings: this.settings.snapshot,
      workspace,
      ...defaults,
      ...page,
      collaborationMode: this.modes.get(thread.id) || "default",
      items: [...merged.values()]
        .sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0))
        .concat(
          previews.filter((preview) => !merged.has(preview.id)),
          pending,
        ),
      running: this.runningThreads.has(thread.id),
      queued: !this.runningThreads.has(thread.id) && this.queue.waiting(thread.id) > 0,
      unconfirmed: this.queue.status(thread.id)?.unconfirmed || false,
      turnId: this.activeTurns.get(thread.id),
      model: config.delivery?.model ?? result.model,
      effort: config.delivery ? "" : result.reasoningEffort,
      eventInstance: this.events.instance,
      pendingInteractions: this.pendingInteractions(),
      queueState: this.turnQueueState(thread.id),
    };
  }

  private async startTurn(msg: any, cancelled: () => boolean) {
    const threadId = msg.threadId;
    const messageId = msg.clientUserMessageId;
    const cwd = this.attachments.workspaceFor(threadId);
    if (!cwd) throw new Error("Thread workspace is unavailable; reopen the session");
    if (cancelled()) throw new Error("Turn cancelled");
    const sessionDirectory = await this.attachments.directoryFor(threadId);
    const permission = this.settings.snapshot.permission;
    if (permission === "config")
      await this.applyConfiguredPermission(threadId, cwd, sessionDirectory);
    const persisted = msg.attachments?.length
      ? await this.attachments.save(threadId, messageId, msg.text, msg.attachments)
      : null;
    let accepted = false;
    const capture = await this.turnFiles?.begin(threadId, this.runningThreads.size > 0);
    try {
      if (cancelled()) throw new Error("Turn cancelled");
      const input: any[] = msg.text ? [{ type: "text", text: msg.text, text_elements: [] }] : [];
      const paths = persisted?.paths || [];
      if (config.delivery) {
        const files = persisted ? await stageProjectInputs(cwd, persisted.prepared) : [];
        for (const attachment of persisted?.prepared || [])
          if (attachment.kind === "image" || attachment.kind === "audio")
            input.push(codexAttachmentInput(attachment, ""));
        input.push({
          type: "text",
          text:
            WEB_UI_CONTEXT_PREFIX +
            " Use /work for project files and deliverables. " +
            "Only the delivered components and project files are available. " +
            "This turn's project inputs relative to /work: " +
            JSON.stringify(files),
          text_elements: [],
        });
      } else {
        for (const [index, attachment] of (persisted?.prepared || []).entries())
          input.push(codexAttachmentInput(attachment, paths[index]));
        input.push({
          type: "text",
          text: threadFileContext(threadId, sessionDirectory, paths),
          text_elements: [],
        });
      }
      const mode = msg.collaborationMode === "plan" ? "plan" : "default";
      const selectedModel =
        config.delivery?.model || msg.model || this.models.find((model) => model.isDefault)?.model;
      const effort = config.delivery ? null : msg.effort || null;
      if (!selectedModel) throw new Error("Choose a model before sending");
      if (capture) {
        await this.turnFiles!.baseline(capture, cancelled);
        if (cancelled()) throw new Error("Turn cancelled");
      }
      if (msg.workbenchBinding) {
        const plan = mode === "plan";
        const fullAccess = config.delivery
          ? !!config.delivery.sidebar && process.env.HG_WORKBENCH_DIRECT === "1"
          : permission === "full";
        const plugin = await this.workbenchTools.begin(msg.workbenchBinding, threadId, {
          plan,
          fullAccess,
        });
        const instruction = [plugin.toolInstructions];
        if (plugin.followsSessionApproval) {
          instruction.push(
            plan
              ? "Plan mode only allows reading the workbench."
              : fullAccess
                ? "This turn allows direct workbench edits. Workbench tools execute directly and return the result. Use the tools without asking the user to confirm in the workbench."
                : "The workbench asks the user to confirm mutations. Wait for the tool result before reporting a change.",
          );
        }
        if (instruction.some(Boolean))
          input.push({
            type: "text",
            text: `[Active workbench: ${plugin.title}]\n${instruction.filter(Boolean).join("\n")}`,
            text_elements: [],
          });
      }
      if (cancelled()) throw new Error("Turn cancelled");
      const result = await this.codex.request("turn/start", {
        threadId,
        input,
        clientUserMessageId: messageId,
        model: selectedModel,
        effort,
        collaborationMode: {
          mode,
          settings: {
            model: selectedModel,
            reasoning_effort: effort,
            developer_instructions: null,
          },
        },
        ...turnPermissionSettings(permission, cwd, sessionDirectory),
        summary: "auto",
      });
      this.modes.set(threadId, mode);
      accepted = true;
      if (cancelled()) {
        await this.codex
          .request("turn/interrupt", { threadId, turnId: result.turn.id })
          .catch(() => {});
        throw new Error("Turn interrupted");
      }
      if (capture) this.turnFiles!.accepted(capture, result.turn);
      const running =
        this.queue.status(threadId)?.messageId === messageId &&
        (!this.activeTurns.has(threadId) || this.activeTurns.get(threadId) === result.turn.id) &&
        result.turn.status !== "completed" &&
        result.turn.status !== "failed" &&
        result.turn.status !== "interrupted";
      if (running) {
        this.runningThreads.add(threadId);
        this.activeTurns.set(threadId, result.turn.id);
        this.busy = true;
      } else if (this.queue.status(threadId)?.messageId === messageId) {
        this.workbenchTools.end(threadId);
      }
      if (persisted)
        await this.attachments.setTurnId(threadId, messageId, result.turn.id).catch(() => {});
      return {
        type: "turn.accepted",
        running,
        threadId,
        turnId: result.turn.id,
        collaborationMode: mode,
        messageId,
        attachments: persisted?.attachments || [],
      };
    } catch (error) {
      if (capture && !(error as any)?.deliveryUnknown) this.turnFiles!.discard(capture);
      if (!accepted && !(error as any)?.deliveryUnknown) this.workbenchTools.end(threadId);
      if (persisted && !accepted && !(error as any)?.deliveryUnknown)
        await this.attachments.removeMessage(threadId, messageId);
      throw error;
    }
  }

  async handle(msg: any): Promise<any[]> {
    if (!msg || typeof msg !== "object" || typeof msg.type !== "string")
      return [{ type: "error", message: "Invalid action" }];
    const action = () =>
      this.turnFiles &&
      msg.scope !== "thread" &&
      ["fs.write", "fs.create", "fs.delete", "fs.upload"].includes(msg.type)
        ? this.turnFiles.edit(() => this.handleAction(msg))
        : this.handleAction(msg);
    const hydration = ["thread.resume", "thread.history", "thread.fork"].includes(msg.type);
    let messages: any[];
    if (hydration) {
      if (this.historyRequests >= 4)
        return [
          {
            type: "error",
            action: msg.type,
            requestId: msg.requestId,
            message: "History is busy loading; retry shortly",
          },
        ];
      this.historyRequests++;
      const queuedAt = Date.now();
      const work = this.historyTail.then(() =>
        Date.now() - queuedAt > 30_000
          ? [{ type: "error", message: "History is busy loading; retry shortly" }]
          : this.handleAction(msg),
      );
      this.historyTail = work.catch(() => {});
      try {
        messages = await work;
      } finally {
        this.historyRequests--;
      }
    } else if (["thread.agents", "thread.agentResult"].includes(msg.type)) {
      if (this.agentRequests >= 2)
        messages = [{ type: "error", message: "Agent inspection is busy; retry shortly" }];
      else {
        this.agentRequests++;
        try {
          messages = await this.handleAction(msg);
        } finally {
          this.agentRequests--;
        }
      }
    } else if (["fs.read", "fs.write", "fs.upload"].includes(msg.type)) {
      if (this.fileRequests >= 2)
        messages = [
          {
            type: "error",
            error: "File service is busy; retry shortly",
            message: "File service is busy; retry shortly",
          },
        ];
      else {
        this.fileRequests++;
        try {
          messages = await action();
        } finally {
          this.fileRequests--;
        }
      }
    } else messages = await action();
    return messages.map((message) => {
      if (message.type === "thread.changed")
        message = {
          ...message,
          thread: this.rememberThread(message.thread.id, message.thread, Boolean(message.archived)),
        };
      if (message.type === "thread.mutated") {
        const thread =
          message.action === "delete"
            ? null
            : message.thread || this.threadSummaries.get(message.threadId)?.thread;
        const summary = this.rememberThread(message.threadId, thread, message.action === "archive");
        this.pendingSummaries.delete(message.threadId);
        if (summary) message = { ...message, thread: summary };
      }
      if (["thread.changed", "thread.mutated"].includes(message.type)) {
        message = { ...message, eventId: crypto.randomUUID() };
        this.events.push(message);
      }
      if (
        message.threadId &&
        ["turn.queued", "turn.accepted", "turn.failed", "turn.unconfirmed"].includes(message.type)
      )
        message = { ...message, queueState: this.turnQueueState(message.threadId) };
      return {
        ...message,
        requestId: message.requestId ?? msg.requestId,
        action: message.action ?? msg.type,
        requestThreadId: msg.threadId,
      };
    });
  }

  private async handleAction(msg: any): Promise<any[]> {
    try {
      if (msg.type === "thread.agents" || msg.type === "thread.agentResult") {
        if (typeof msg.threadId !== "string" || !msg.threadId)
          throw new Error("Choose a session first");
        if (msg.type === "thread.agents")
          return [
            {
              type: "agents.list",
              ...(await listAgents(this.codex, msg.threadId, [...this.threadSummaries.values()])),
            },
          ];
        if (typeof msg.agentId !== "string" || !msg.agentId)
          throw new Error("Choose an agent first");
        return [
          {
            type: "agents.result",
            ...(await readAgentResult(this.codex, msg.threadId, msg.agentId)),
          },
        ];
      }
      if (msg.type === "turn.status") {
        const state = await this.reconcileThread(String(msg.threadId || ""));
        if (state.stale) return [state];
        const receipt =
          typeof msg.clientUserMessageId === "string"
            ? this.queue.receipt(msg.threadId, msg.clientUserMessageId)
            : undefined;
        return [...(receipt ? [receipt] : []), state];
      }
      if (msg.type === "settings.read")
        return [{ type: "settings.updated", settings: this.settings.snapshot }];
      if (msg.type === "settings.update") {
        if (config.delivery) throw new Error("Permissions are fixed for this project");
        const settings = await this.settings.updatePermission(msg.permission);
        const message = { type: "settings.updated", settings };
        this.events.push(message);
        return [message];
      }
      if (msg.type === "thread.list") {
        const result = await this.listThreads(
          Boolean(msg.archived),
          typeof msg.cursor === "string" ? msg.cursor : null,
        );
        return [
          {
            type: "threads",
            archived: Boolean(msg.archived),
            append: Boolean(msg.cursor),
            refresh: Boolean(msg.refresh),
            threads: (result.data || []).map((thread: any) => ({
              ...threadSummary(thread),
              queued: this.queue.waiting(thread.id) > 0,
            })),
            nextCursor: result.nextCursor || null,
          },
        ];
      }
      if (msg.type === "model.list") {
        const [result, defaults] = await Promise.all([
          this.listModels(),
          this.readModelDefaults(this.fs.isSelected ? this.fs.path : undefined),
        ]);
        this.models = result.data || [];
        return [{ type: "models", models: this.models, ...defaults }];
      }
      if (msg.type === "thread.create") {
        const scope = await this.workspaceFor({ workspaceToken: msg.workspaceToken });
        const startArgs = {
          cwd: scope.path,
          model: msg.model || null,
          ...threadPermissionSettings(this.settings.snapshot.permission),
          experimentalRawEvents: false,
        };
        const result = msg.workbenchBinding
          ? await this.workbenchTools.createThread(msg.workbenchBinding, (plugin) =>
              this.codex.request("thread/start", {
                ...startArgs,
                dynamicTools: plugin.tools?.map(({ name, description, inputSchema }) => ({
                  type: "function",
                  name,
                  description,
                  inputSchema,
                })),
              }),
            )
          : await this.codex.request("thread/start", startArgs);
        this.attachments.bindThread(result.thread.id, result.thread.cwd || scope.path);
        this.activeThreadId = result.thread.id;
        const thread = threadSummary(result.thread);
        return [
          {
            type: "thread.active",
            thread,
            settings: this.settings.snapshot,
            workspace: { ...this.workspaceMeta(scope), sessionFileThreads: [thread.id] },
            items: [],
            historyCursor: null,
            hasEarlier: false,
            model: config.delivery?.model ?? result.model,
            effort: config.delivery ? "" : result.reasoningEffort,
          },
          { type: "thread.changed", thread },
        ];
      }
      if (msg.type === "thread.resume") {
        const since = this.stateRevision;
        return [
          await this.activate(
            await this.codex.request("thread/resume", {
              threadId: msg.threadId,
              excludeTurns: true,
              ...(!config.delivery && this.runningThreads.has(msg.threadId)
                ? {}
                : threadPermissionSettings(this.settings.snapshot.permission)),
            }),
            since,
          ),
        ];
      }
      if (msg.type === "thread.fork") {
        const lastTurnId = typeof msg.turnId === "string" ? msg.turnId.trim() : "";
        if (!lastTurnId) throw new Error("Choose a Codex response to branch from");
        const since = this.stateRevision;
        const result = await this.codex.request("thread/fork", {
          threadId: msg.threadId,
          lastTurnId,
          excludeTurns: true,
          ...threadPermissionSettings(this.settings.snapshot.permission),
        });
        return [
          await this.activate(result, since),
          { type: "thread.changed", thread: threadSummary(result.thread) },
        ];
      }
      if (msg.type === "thread.history") {
        const result = await this.codex.request("thread/read", {
          threadId: msg.threadId,
          includeTurns: false,
        });
        return [
          {
            type: "history.items",
            threadId: msg.threadId,
            ...(await this.threadPage(result.thread, msg.before)),
          },
        ];
      }
      if (msg.type === "thread.archive") {
        if (this.queue.status(msg.threadId) || this.runningThreads.has(msg.threadId))
          throw new Error("Stop the task before archiving this thread");
        await this.codex.request("thread/archive", { threadId: msg.threadId });
        if (this.activeThreadId === msg.threadId) this.activeThreadId = "";
        return [{ type: "thread.mutated", action: "archive", threadId: msg.threadId }];
      }
      if (msg.type === "thread.unarchive") {
        const result = await this.codex.request("thread/unarchive", { threadId: msg.threadId });
        return [
          {
            type: "thread.mutated",
            action: "unarchive",
            threadId: msg.threadId,
            thread: threadSummary(result.thread),
          },
        ];
      }
      if (msg.type === "thread.delete") {
        if (this.queue.status(msg.threadId) || this.runningThreads.has(msg.threadId))
          throw new Error("Stop the task before deleting this thread");
        await this.codex.request("thread/delete", { threadId: msg.threadId });
        await this.turnFiles?.removeThread(String(msg.threadId || ""));
        await this.workbenchTools.forget(msg.threadId).catch(() => {});
        await this.attachments.removeThread(String(msg.threadId || ""));
        for (const [id, entry] of this.pendingApprovals)
          if (entry.threadId === msg.threadId) this.expireApproval(id);
        for (const [id, entry] of this.questions)
          if (entry.threadId === msg.threadId) {
            if (entry.item.status === "pending") this.expireQuestion(entry);
            this.questions.delete(id);
          }
        if (this.activeThreadId === msg.threadId) this.activeThreadId = "";
        return [{ type: "thread.mutated", action: "delete", threadId: msg.threadId }];
      }
      if (msg.type === "turn.send") {
        this.ensureWritable(msg.threadId);
        if (this.codex.status !== "ready") throw new Error("Codex is not ready");
        const text = String(msg.text || "").trim();
        const inputs = Array.isArray(msg.attachments) ? msg.attachments : [];
        if (!text && !inputs.length) return [];
        const { maxFiles } = config.uploadLimits.attachments;
        if (inputs.length > maxFiles)
          throw new Error(`At most ${maxFiles} attachments are allowed`);
        const threadId = String(msg.threadId || "");
        const messageId =
          typeof msg.clientUserMessageId === "string" &&
          /^[A-Za-z0-9_-]{1,160}$/.test(msg.clientUserMessageId)
            ? msg.clientUserMessageId
            : crypto.randomUUID();
        const receipt = this.queue.receipt(threadId, messageId);
        if (receipt) return [receipt];
        if (!this.attachments.workspaceFor(threadId))
          throw new Error("Thread workspace is unavailable; resume the thread before sending");
        if (msg.workbenchBinding)
          await this.workbenchTools.validate(msg.workbenchBinding, threadId);
        return [
          await this.queue.submit({
            ...msg,
            text,
            attachments: inputs,
            threadId,
            clientUserMessageId: messageId,
          }),
        ];
      }
      if (msg.type === "turn.cancelQueued") {
        const threadId = String(msg.threadId || "");
        const messageId = msg.messageId;
        if (typeof messageId !== "string") throw new Error("Choose a queued message to cancel");
        const previous = this.queue.receipt(threadId, messageId);
        if (previous?.cancelled) return [previous];
        if (!(await this.queue.cancel(threadId, messageId)))
          throw new Error("This message has already started or left the queue");
        return [this.queue.receipt(threadId, messageId)];
      }
      if (msg.type === "turn.interrupt") {
        const threadId = String(msg.threadId || "");
        let turnId = this.activeTurns.get(threadId) || msg.turnId;
        if (!turnId && !this.runningThreads.has(threadId) && (await this.queue.cancel(threadId)))
          return [];
        if (!turnId) {
          try {
            const turns = await this.codex.request("thread/turns/list", {
              threadId,
              limit: 1,
              sortDirection: "desc",
            });
            turnId = turns.data?.find((turn: any) => turn.status === "inProgress")?.id;
          } catch (error) {
            if (
              (error as any)?.code !== -32601 &&
              !/unknown.*(method|variant)|method.*(not found|unsupported)/i.test(String(error))
            )
              throw error;
            const result = await this.codex.request("thread/read", {
              threadId,
              includeTurns: true,
            });
            turnId = runningTurn(result.thread).turnId;
          }
        }
        if (!turnId)
          throw new Error("No active turn to stop. Reopen the session to refresh its state.");
        await this.codex.request("turn/interrupt", { threadId, turnId });
        return [];
      }
      if (msg.type === "input.respond") {
        const entry = this.questions.get(msg.questionId);
        if (!entry || entry.threadId !== msg.threadId)
          throw new Error("This question is no longer available; reopen the session");
        if (entry.item.status === "answered" || entry.item.status === "dismissed")
          return [{ type: "items", threadId: msg.threadId, items: [entry.item] }];
        if (entry.item.status !== "pending")
          throw new Error("This question is no longer awaiting an answer");
        if (entry.responding) throw new Error("Your answer is being submitted");
        if (msg.dismiss && entry.item.blocking)
          throw new Error("Answer the question or stop the task");
        const answers = msg.dismiss ? {} : validateAnswers(entry.item.questions, msg.answers);
        entry.responding = true;
        try {
          if (entry.item.source === "request")
            this.codex.respond(entry.item.requestId!, { answers });
          else if (!msg.dismiss) {
            const text = entry.item.questions
              .map(
                (question) =>
                  `${question.question}\nAnswer: ${answers[question.id].answers.join("; ")}`,
              )
              .join("\n\n");
            const messageId = `answer-${crypto.randomUUID()}`;
            let turnId = this.activeTurns.get(msg.threadId);
            if (this.runningThreads.has(msg.threadId)) {
              if (!turnId) {
                const latest = await this.codex.request("thread/turns/list", {
                  threadId: msg.threadId,
                  limit: 1,
                  sortDirection: "desc",
                });
                turnId = latest.data?.find((turn: any) => turn.status === "inProgress")?.id;
              }
              if (!turnId) throw new Error("Task state is refreshing; please retry shortly");
              await this.codex.request("turn/steer", {
                threadId: msg.threadId,
                expectedTurnId: turnId,
                clientUserMessageId: messageId,
                input: [{ type: "text", text, text_elements: [] }],
              });
              this.events.push({
                type: "items",
                threadId: msg.threadId,
                items: [
                  { type: "user_message", id: messageId, text, turnId, timestamp: Date.now() },
                ],
              });
            } else {
              await this.queue.submit({
                type: "turn.send",
                threadId: msg.threadId,
                text,
                attachments: [],
                clientUserMessageId: messageId,
                model: msg.model,
                effort: msg.effort,
                collaborationMode: this.modes.get(msg.threadId) || "default",
              });
            }
          }
          entry.item = {
            ...entry.item,
            status: msg.dismiss ? "dismissed" : "answered",
            ...(msg.dismiss ? {} : { answers: displayAnswers(entry.item.questions, answers) }),
          };
          this.rememberQuestion(entry.threadId, entry.item);
          const result = { type: "items", threadId: msg.threadId, items: [entry.item] };
          this.events.push(result);
          return [result];
        } finally {
          entry.responding = false;
        }
      }
      if (msg.type === "approval.respond") {
        const entry = this.pendingApprovals.get(msg.approvalId);
        if (!entry || entry.threadId !== msg.threadId)
          throw new Error("This approval is no longer pending in this thread");
        if (
          !entry.item.decisions.some(
            (decision: any) => JSON.stringify(decision) === JSON.stringify(msg.decision),
          )
        )
          throw new Error("Invalid approval decision");
        this.codex.respond(msg.approvalId, { decision: msg.decision });
        this.pendingApprovals.delete(msg.approvalId);
        const key = typeof msg.decision === "string" ? msg.decision : Object.keys(msg.decision)[0];
        const result = {
          type: "items",
          threadId: msg.threadId,
          items: [
            {
              ...entry.item,
              status: key === "decline" || key === "cancel" ? "denied" : "approved",
            },
          ],
        };
        this.events.push(result);
        return [result];
      }
      const scope = msg.type.startsWith("fs.")
        ? await this.filesFor(msg, !["fs.list", "fs.search", "fs.read"].includes(msg.type))
        : this.fs;
      if (msg.type === "fs.list")
        return [
          { type: "fs.entries", path: msg.path || "", entries: await scope.list(msg.path || "") },
        ];
      if (msg.type === "fs.search")
        return [{ type: "fs.search", ...(await scope.search(String(msg.query || ""))) }];
      if (msg.type === "fs.read")
        return [{ type: "fs.file", path: msg.path, file: await scope.read(msg.path) }];
      if (msg.type === "fs.write")
        return [
          {
            type: "fs.saved",
            path: msg.path,
            file: await scope.write(msg.path, String(msg.content ?? ""), msg.revision),
          },
        ];
      if (msg.type === "fs.create")
        return [
          {
            type: "fs.created",
            requestId: msg.requestId,
            file: await scope.create(String(msg.directory || ""), String(msg.name || "")),
          },
        ];
      if (msg.type === "fs.delete")
        return [
          {
            type: "fs.deleted",
            requestId: msg.requestId,
            file: await scope.delete(String(msg.path || "")),
          },
        ];
      if (msg.type === "fs.upload")
        return [
          {
            type: "fs.uploaded",
            requestId: msg.requestId,
            file: await scope.upload(
              String(msg.directory || ""),
              String(msg.name || ""),
              String(msg.data || ""),
            ),
          },
        ];
      if (msg.type === "workspace.list")
        return [
          {
            type: "workspace.entries",
            path: msg.path || "",
            entries: await this.fs.listWorkspaces(msg.path || "", Boolean(msg.showHidden)),
            base: this.fs.basePath,
            current: this.fs.path,
          },
        ];
      if (msg.type === "workspace.reset") {
        const defaults = await this.readModelDefaults(
          this.fs.isSelected ? this.fs.path : undefined,
        );
        return [
          {
            type: "workspace.selected",
            ...this.defaultWorkspaceMeta(),
            sessionFileThreads: [],
            ...defaults,
          },
        ];
      }
      if (msg.type === "workspace.resolve")
        return [
          {
            type: "workspace.resolved",
            ...(await this.fs.resolveWorkspace(String(msg.path || ""))),
          },
        ];
      if (msg.type === "workspace.select") {
        const selected = await this.fs.resolveWorkspace(String(msg.path || this.fs.basePath));
        const selectedScope = await this.fs.scoped(selected.absolute);
        const defaults = await this.readModelDefaults(selectedScope.path);
        return [
          {
            type: "workspace.selected",
            path: selected.absolute,
            relative: selected.path,
            ...this.workspaceMeta(selectedScope),
            ...defaults,
          },
        ];
      }
      if (msg.type === "system.usage") {
        if (!this.resourceSample || Date.now() - this.resourceSample.at > 2000) {
          this.resourceRequest ||= processTreeMemory(process.pid, this.codex.pid)
            .then((tree) => {
              const memory = process.memoryUsage();
              this.resourceSample = {
                at: Date.now(),
                value: {
                  rss: memory.rss,
                  heapUsed: memory.heapUsed,
                  heapTotal: memory.heapTotal,
                  heapLimit: v8.getHeapStatistics().heap_size_limit,
                  external: memory.external,
                  ...tree,
                  totalRss: memory.rss + (tree.codexRss || 0) + (tree.childRss || 0),
                  uptime: process.uptime(),
                  eventBytes: this.events.retainedBytes,
                  queued: this.queue.queued,
                },
              };
            })
            .finally(() => {
              this.resourceRequest = undefined;
            });
          await this.resourceRequest;
        }
        return [{ type: "system.usage", usage: this.resourceSample!.value }];
      }
      if (msg.type === "account.usage") {
        if (config.delivery)
          return [{ type: "account.usage", usage: null, rateLimits: null, unavailable: true }];
        const [usage, limits] = await Promise.allSettled([
          this.codex.request("account/usage/read"),
          this.codex.request("account/rateLimits/read"),
        ]);
        return [
          {
            type: "account.usage",
            usage: usage.status === "fulfilled" ? usage.value : null,
            rateLimits: limits.status === "fulfilled" ? limits.value : null,
            unavailable: usage.status === "rejected" && limits.status === "rejected",
          },
        ];
      }
      if (["runtime.restart", "runtime.stop", "runtime.start"].includes(msg.type)) {
        if (config.delivery) throw new Error("Manage this workbench in Console");
        if (this.lifecycle) throw new Error("A runtime operation is already in progress");
        this.lifecycle = (async () => {
          if (msg.type !== "runtime.start") {
            await this.codex.stop();
            await this.queue.reset();
            this.runningThreads.clear();
            this.activeTurns.clear();
            for (const id of this.pendingApprovals.keys()) this.expireApproval(id);
            this.expireQuestions();
            this.busy = false;
            this.startedAt = null;
            this.models = [];
          }
          if (msg.type !== "runtime.stop") await this.start();
          return [{ type: "status", codexStatus: this.codex.status, runtime: this.runtime() }];
        })();
        try {
          return await this.lifecycle;
        } finally {
          this.lifecycle = undefined;
        }
      }
      throw new Error(`Unsupported action: ${msg.type || "unknown"}`);
    } catch (error) {
      const message = errorMessage(error);
      if (msg.type === "fs.list")
        return [{ type: "fs.entries", path: msg.path || "", error: message }];
      if (msg.type === "fs.read") return [{ type: "fs.file", path: msg.path, error: message }];
      if (msg.type === "fs.write") return [{ type: "fs.saved", path: msg.path, error: message }];
      if (msg.type === "fs.upload")
        return [{ type: "fs.uploaded", requestId: msg.requestId, error: message }];
      if (msg.type === "fs.create")
        return [{ type: "fs.created", requestId: msg.requestId, error: message }];
      if (msg.type === "fs.delete")
        return [{ type: "fs.deleted", requestId: msg.requestId, error: message }];
      if (msg.type === "workspace.list")
        return [
          {
            type: "workspace.entries",
            path: msg.path || "",
            entries: [],
            error: message,
            base: this.fs.basePath,
            current: this.fs.path,
          },
        ];
      return [
        {
          type: "error",
          requestId: msg.requestId,
          threadId: msg.threadId,
          messageId: msg.clientUserMessageId,
          message,
        },
      ];
    }
  }
}
