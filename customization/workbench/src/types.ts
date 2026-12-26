import type { WorkbenchToolResult } from "../server/workbench/manifest";

export type UserAttachment = {
  id?: string;
  name: string;
  mime?: string;
  kind: "image" | "audio" | "text" | "file";
  data?: string;
  size?: number;
  messageId?: string;
  unavailable?: boolean;
};
export type ApprovalDecision = string | Record<string, unknown>;
export type Question = {
  id: string;
  header: string;
  question: string;
  isOther: boolean;
  isSecret: boolean;
  options: Array<{ label: string; description: string }> | null;
};
export type QuestionAnswers = Record<string, { answers: string[] }>;
export type CollaborationMode = "default" | "plan";
type TimedItem = {
  timestamp?: number;
  turnId?: string;
  turnStartedAt?: number;
  turnCompletedAt?: number;
  turnDurationMs?: number;
  delta?: boolean;
};
export type UiItem = TimedItem &
  (
    | {
        type: "user_message";
        id: string;
        text: string;
        attachments?: UserAttachment[];
        attachmentThreadId?: string;
        delivery?: "sending" | "unknown" | "queued" | "sent" | "failed";
        failure?: string;
      }
    | {
        type: "assistant_message";
        id: string;
        text: string;
        streaming: boolean;
        phase?: "commentary" | "final_answer";
      }
    | { type: "generated_image"; id: string; src: string; alt: string }
    | { type: "thinking"; id: string; text: string; status: "running" | "done" }
    | {
        type: "command";
        id: string;
        command: string;
        output: string;
        status: "running" | "done" | "error";
        workbenchResult?: WorkbenchToolResult | null;
      }
    | { type: "file_read"; id: string; path: string }
    | { type: "file_change"; id: string; path: string; diff?: string; status?: string }
    | {
        type: "status";
        id: string;
        title: string;
        detail?: string;
        tone?: "info" | "success" | "warning";
      }
    | {
        type: "approval";
        id: string;
        requestId: number | string;
        description: string;
        status: "pending" | "approved" | "denied" | "expired";
        decisions: ApprovalDecision[];
        approvalKind: "command" | "file";
      }
    | {
        type: "question";
        id: string;
        requestId?: number | string;
        source: "request" | "message";
        blocking: boolean;
        questions: Question[];
        status: "pending" | "answered" | "dismissed" | "expired";
        answers?: QuestionAnswers;
      }
    | { type: "plan"; id: string; text: string; streaming: boolean; ready?: boolean }
    | { type: "error"; id: string; message: string }
  );

export type Thread = {
  deliveryReadOnly?: boolean;
  queued?: boolean;
  id: string;
  preview: string;
  name?: string | null;
  cwd?: string;
  createdAt?: number;
  updatedAt: number;
  forkedFromId?: string | null;
  parentThreadId?: string | null;
  source?: unknown;
  status?: { type?: string; activeFlags?: string[] } | string;
};
export type FileEntry = { name: string; path: string; type: "directory" | "file" };
export type FileScope = "workspace" | "thread";
export type PendingInteraction = {
  threadId: string;
  id: string;
  type: "approval" | "question";
};

export type ModelOption = {
  id: string;
  model: string;
  displayName: string;
  description: string;
  isDefault: boolean;
  defaultReasoningEffort: string;
  supportedReasoningEfforts: Array<{ reasoningEffort: string; description: string }>;
};
