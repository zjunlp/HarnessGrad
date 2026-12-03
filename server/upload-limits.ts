export const MEBIBYTE = 1024 * 1024;

export type UploadLimit = {
  maxFiles: number;
  maxFileBytes: number;
  maxTotalBytes: number;
};

export const defaultUploadLimits = {
  attachments: { maxFiles: 4, maxFileBytes: 10 * MEBIBYTE, maxTotalBytes: 10 * MEBIBYTE },
  files: { maxFiles: 10, maxFileBytes: 10 * MEBIBYTE, maxTotalBytes: 25 * MEBIBYTE },
};

export const uploadSizeLabel = (bytes: number) => `${bytes / MEBIBYTE} MiB`;
