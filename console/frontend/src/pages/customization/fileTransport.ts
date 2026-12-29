import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import type { FileEvaluator } from '../../../../../customization/contract';
import type { FileRow } from './customizationInput';

export function encodeBase64(bytes: Uint8Array) {
  // Chunk on whole triples so there is no Base64 padding between slices.
  // Keep each spread small enough for browser argument stacks.
  const chunk = 3 * 8192;
  const parts = [];
  for (let i = 0; i < bytes.length; i += chunk)
    parts.push(btoa(String.fromCharCode(...bytes.subarray(i, i + chunk))));
  return parts.join('');
}

function decode(value: string) {
  const raw = atob(value);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

// A binary upload and UTF-8 text can produce exactly the same input file.
// Only re-encode when the two representations differ.
export function sameFileBytes(left: FileRow, right: FileRow) {
  if (left.encoding === right.encoding) return left.content === right.content;
  const [bytes, text] = left.encoding ? [left, right] : [right, left];
  return bytes.content === encodeBase64(new TextEncoder().encode(text.content));
}

function utf8(bytes: Uint8Array) {
  if (bytes.includes(0)) throw new Error();
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
}

export async function readUpload(file: File): Promise<FileRow> {
  const name = file.name;
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (!/\.(png|jpe?g|webp|gif|pdf|zip|xlsx?|docx?|pptx?|bin|gz|wav|mp[34])$/i.test(name)) {
    try { return { name, content: utf8(bytes) }; } catch { /* Preserve undecodable data as bytes. */ }
  }
  return { name, content: encodeBase64(bytes), encoding: 'base64' };
}

export function comparisonMode(row: FileRow): FileEvaluator['kind'] {
  if (row.encoding) return 'bytes';
  return row.evaluator?.kind ?? (/\.csv$/i.test(row.name) ? 'csv' : /\.json$/i.test(row.name) ? 'json' : 'text');
}

export function changeFileMode(row: FileRow, kind: FileEvaluator['kind'], input: boolean): FileRow {
  const binary = kind === 'bytes';
  let content = row.content;
  if (binary && !row.encoding) content = encodeBase64(new TextEncoder().encode(content));
  if (!binary && row.encoding) content = utf8(decode(content));
  return { name: row.name, content, encoding: binary ? 'base64' : undefined,
    ...(row.noReference && { noReference: true }), evaluator: input || row.noReference ? undefined : { kind } };
}

export function byteCount(base64: string) {
  return base64.length / 4 * 3 - (base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0);
}

export function attachmentPreview(content: string, encoding?: 'base64') {
  if (!encoding) return content;
  const bytes = decode(content);
  return bytes.length + ' B · SHA-256 ' + bytesToHex(sha256(bytes));
}

export function downloadFile(path: string, text: string, binary: boolean) {
  const link = document.createElement('a');
  link.download = path.split(/[\\/]/).at(-1) || 'file.txt';
  link.href = URL.createObjectURL(fileBlob(text, binary));
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

export function fileBlob(content: string, binary: boolean) {
  return binary
    ? new Blob([decode(content)], { type: 'application/octet-stream' })
    : new Blob([content], { type: 'text/plain;charset=utf-8' });
}
