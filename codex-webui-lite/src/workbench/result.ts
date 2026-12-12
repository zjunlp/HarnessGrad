import type { WorkbenchToolResult, WorkbenchToolSource } from "../../server/workbench/manifest";
import type { UiItem } from "../types";

export function matchingResults(items: UiItem[], sources: WorkbenchToolSource[], limit = 32) {
  if (!sources.length) return [];
  const seen = new Set<string>();
  const matched: Array<{ id: string } & WorkbenchToolResult> = [];
  for (let index = items.length - 1; index >= 0 && matched.length < limit; index--) {
    const item = items[index];
    if (item.type !== "command" || !item.workbenchResult) continue;
    const { server, tool } = item.workbenchResult;
    if (
      !sources.some((source) => source.server === server && (source.tool === "*" || source.tool === tool))
    )
      continue;
    const key = `${server}\0${tool}`;
    if (seen.has(key)) continue;
    seen.add(key);
    matched.push({ id: item.id, ...item.workbenchResult });
  }
  return matched;
}

export type HostBridge = {
  insertDraft: (text: string) => boolean;
};

// Forward complete, explicitly named JSON blocks from the latest final answer.
export function latestArtifacts(items: UiItem[], formats: string[]) {
  if (!formats.length) return [];
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index];
    if (item.type === "user_message") break;
    if (item.type !== "assistant_message" || item.streaming || item.phase === "commentary")
      continue;
    const artifacts = new Map<string, { id: string; format: string; data: unknown }>();
    const blocks = item.text.matchAll(/^```([a-z0-9-]+)[ \t]*\r?\n([\s\S]*?)^```[ \t]*\r?$/gm);
    for (const [, format, body] of blocks) {
      if (!formats.includes(format) || body.length > 12_000) continue;
      try {
        artifacts.set(format, { id: `${item.id}:${format}`, format, data: JSON.parse(body) });
      } catch {
        // Incomplete or malformed JSON is visible in chat only.
      }
    }
    return [...artifacts.values()];
  }
  return [];
}
