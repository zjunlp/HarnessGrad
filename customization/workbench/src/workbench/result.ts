import type { WorkbenchToolResult, WorkbenchToolSource } from "../../server/workbench/manifest";
import type { UiItem } from "../types";

export type ToolItem = Extract<UiItem, { type: "command" }> & {
  workbenchResult: WorkbenchToolResult;
};

export function latestResult(items: UiItem[], source: WorkbenchToolSource): ToolItem | undefined {
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index];
    if (
      item.type === "command" &&
      item.workbenchResult?.server === source.server &&
      item.workbenchResult.tool === source.tool
    )
      return { ...item, workbenchResult: item.workbenchResult };
  }
}

export function getField(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" && Object.hasOwn(value, key)
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

export type HostBridge = {
  insertDraft: (text: string) => boolean;
  importDocument?: (file: File) => Promise<SessionDocument>;
  documentUrl?: (path: string) => string;
  documentLimit: number;
};

export type SessionDocument = { path: string; agentPath: string };

export function downloadFile(name: string, value: string, type: string) {
  const url = URL.createObjectURL(new Blob([value], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
