import { defaultUrlTransform } from "react-markdown";
import { projectRoot } from "./delivery";
import type { FileScope } from "./types";

import { absoluteFilePath, normalizeFilePath, workspaceFile } from "../server/workspace-path";
export { normalizeFilePath, workspaceFile };

// Local paths are sent through the file API rather than opened by the browser.
export const markdownUrlTransform = (url: string, key: string) =>
  ["href", "src"].includes(key) &&
  (/^[A-Za-z]:[\\/]/.test(url) || (/^file:/i.test(url) && absoluteFilePath(normalizeFilePath(url))))
    ? url
    : defaultUrlTransform(url);

export function conversationFile(
  href: string,
  workspace: string,
  sessionDirectory: string,
  inheritedDirectories: string[] = [],
  projectOnly = false,
) {
  const normalized = normalizeFilePath(href);
  if (normalized.startsWith("/") || /^[a-z]:\//i.test(normalized)) {
    for (const directory of [sessionDirectory, ...inheritedDirectories].filter(Boolean)) {
      const session = workspaceFile(href, directory);
      if (session && !session.unavailable)
        return {
          ...session,
          scope: "thread" as const,
          ownerThreadId: directory.replaceAll("\\", "/").split("/").pop()!,
        };
    }
  }
  // Earlier sessions use the installed project path. Current delivery tools
  // see the same files under /work. Resolve both through the project file API.
  let project = workspaceFile(href, workspace, projectOnly);
  if (projectOnly && project?.unavailable && normalized.startsWith(projectRoot + "/"))
    project = workspaceFile(href, projectRoot);
  if (!projectOnly && project?.unavailable) {
    const root = workspace.replaceAll("\\", "/");
    const local = absoluteFilePath(normalized)
      ? normalized
      : normalized.split("/").includes("..") && absoluteFilePath(root)
        ? `${root.replace(/\/$/, "")}/${normalized}`
        : "";
    if (local)
      return {
        unavailable: false as const,
        path: local,
        scope: "local" as const,
        ownerThreadId: undefined,
      };
  }
  return project ? { ...project, scope: "workspace" as const, ownerThreadId: undefined } : null;
}

export const workspaceLinkUrl = (
  relativePath: string,
  prefix: string,
  scope: FileScope = "workspace",
  threadId = "",
) =>
  `${prefix}/?${new URLSearchParams({ file: relativePath, scope, ...(threadId ? { session: threadId } : {}) })}`;
