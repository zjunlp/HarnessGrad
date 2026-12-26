import os from "node:os";
import path from "node:path";
import { deliveryConfig } from "./delivery.js";
import { defaultUploadLimits, MEBIBYTE } from "./upload-limits.js";

export const codexHome = path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"));

const defaultWorkspace = process.env.CODEX_WEB_DEFAULT_WORKSPACE;

function flag(name: string) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

export function normalizeBasePath(value = "/") {
  const clean = `/${value}`.replace(/\/+/g, "/").replace(/\/$/, "");
  return clean === "" ? "/" : clean;
}

function basicAuth(value = process.env.CODEX_WEB_AUTH) {
  if (!value) return null;
  const separator = value.indexOf(":");
  if (separator < 1 || separator === value.length - 1)
    throw new Error("CODEX_WEB_AUTH must use the format username:password");
  return { username: value.slice(0, separator), password: value.slice(separator + 1) };
}

function positiveInteger(name: string, unit = 1) {
  const value = process.env[name]?.trim();
  if (!value) return undefined;
  const amount = Number(value) * unit;
  if (!/^\d+$/.test(value) || amount <= 0 || !Number.isSafeInteger(amount))
    throw new Error(`${name} must be a positive integer within range`);
  return amount;
}

const maxFiles = positiveInteger("CODEX_WEB_UPLOAD_MAX_FILES");
const maxFileBytes =
  positiveInteger("CODEX_WEB_UPLOAD_MAX_FILE_MB", MEBIBYTE) ??
  defaultUploadLimits.files.maxFileBytes;
// Attachments and older file clients send Base64 JSON that must fit in the Node heap.
export const maxBufferedUploadBytes = 32 * MEBIBYTE;
const maxAttachmentFileBytes = Math.min(maxFileBytes, maxBufferedUploadBytes);
const uploadLimits = {
  attachments: {
    maxFiles: maxFiles ?? defaultUploadLimits.attachments.maxFiles,
    maxFileBytes: maxAttachmentFileBytes,
    maxTotalBytes: Math.min(
      positiveInteger("CODEX_WEB_ATTACHMENT_MAX_TOTAL_MB", MEBIBYTE) ??
        Math.max(defaultUploadLimits.attachments.maxTotalBytes, maxAttachmentFileBytes),
      maxBufferedUploadBytes,
    ),
  },
  files: {
    maxFiles: maxFiles ?? defaultUploadLimits.files.maxFiles,
    maxFileBytes,
    maxTotalBytes:
      positiveInteger("CODEX_WEB_UPLOAD_MAX_BATCH_MB", MEBIBYTE) ??
      Math.max(defaultUploadLimits.files.maxTotalBytes, maxFileBytes),
  },
};

const maxFileUploadBytes = Math.min(maxFileBytes, uploadLimits.files.maxTotalBytes);
const maxLegacyFileUploadBytes = Math.min(maxBufferedUploadBytes, maxFileUploadBytes);
// A turn can contain multiple separately padded files.
const attachmentBytes = Math.min(
  uploadLimits.attachments.maxTotalBytes,
  maxAttachmentFileBytes * uploadLimits.attachments.maxFiles,
);
const attachmentPadding = Math.min(uploadLimits.attachments.maxFiles, attachmentBytes) - 1;
const encodedUploadBytes =
  4 *
  Math.max(
    Math.ceil(maxLegacyFileUploadBytes / 3),
    Math.ceil(attachmentBytes / 3) + attachmentPadding,
  );
// Allow 2 MiB for JSON, the prompt, and attachment metadata.
const maxActionBodyBytes = Math.max(16, Math.ceil(encodedUploadBytes / MEBIBYTE) + 2) * MEBIBYTE;

const locked = deliveryConfig();
export const config = {
  delivery: locked?.delivery,
  codexBin: locked?.bin,
  host: process.env.CODEX_WEB_HOST || "127.0.0.1",
  port: Number(process.env.CODEX_WEB_PORT || flag("--port") || 8765),
  basePath: normalizeBasePath(process.env.CODEX_WEB_BASE_PATH || flag("--base-path") || "/"),
  workspace: defaultWorkspace?.trim() ? defaultWorkspace : os.homedir(),
  workspaceExplicit: Boolean(defaultWorkspace?.trim()),
  workbenchDirectory: path.resolve(
    process.env.CODEX_WEB_WORKBENCH_DIR || path.join(codexHome, "web-ui", "workbenches"),
  ),
  auth: basicAuth(),
  dev: process.argv.includes("--dev"),
  uploadLimits,
  maxFileUploadBytes,
  maxLegacyFileUploadBytes,
  maxActionBodyBytes,
};

export const route = (suffix = "") =>
  `${config.basePath === "/" ? "" : config.basePath}${suffix || "/"}`;
