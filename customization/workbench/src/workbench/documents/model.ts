import type { SessionDocument } from "../result";

export type DocumentSource = {
  id: string;
  name: string;
  format: "pdf" | "markdown";
  example?: string;
  browserFile?: File;
  session?: SessionDocument;
};
export type EvidenceAnchor = {
  page?: number;
  line?: number;
  quote: string;
  match?: string;
  offset?: number;
};
export type EvidenceMatch = EvidenceAnchor & {
  id: string;
  sourceId: string;
  sourceName: string;
  version: string;
};
export type ReviewStatus = "pending" | "verified" | "rejected";

export const MAX_DOCUMENTS = 12;
export const DOCUMENT_SIZE_LIMIT = 10 * 1024 * 1024;
export const MAX_REVIEW_PAGES = 60;
export const MAX_MATCHES = 80;

export function documentFormat(name: string): DocumentSource["format"] | undefined {
  if (/\.pdf$/i.test(name)) return "pdf";
  if (/\.(md|markdown|txt)$/i.test(name)) return "markdown";
}

export function readSources(key: string): DocumentSource[] {
  try {
    const rows: unknown = JSON.parse(localStorage.getItem(key) || "[]");
    if (!Array.isArray(rows)) return [];
    return rows
      .filter(
        (item): item is DocumentSource =>
          typeof item?.id === "string" &&
          typeof item.name === "string" &&
          documentFormat(item.name) === item.format &&
          typeof item.session?.path === "string" &&
          typeof item.session?.agentPath === "string",
      )
      .slice(0, MAX_DOCUMENTS)
      .map(({ id, name, format, session }) => ({ id, name, format, session }));
  } catch {
    return [];
  }
}

export function readReviewStatuses(key: string): Record<string, ReviewStatus> {
  try {
    const raw = JSON.parse(localStorage.getItem(key) || "{}");
    return Object.fromEntries(
      Object.entries(raw)
        .filter(([, status]) => status === "verified" || status === "rejected")
        .slice(-300),
    ) as Record<string, ReviewStatus>;
  } catch {
    return {};
  }
}

export async function sourceBytes(
  source: DocumentSource,
  documentUrl?: (path: string) => string,
  signal?: AbortSignal,
) {
  if (source.example !== undefined) return new TextEncoder().encode(source.example);
  if (source.browserFile) return new Uint8Array(await source.browserFile.arrayBuffer());
  if (!source.session || !documentUrl) throw new Error("This document is no longer available.");
  const response = await fetch(documentUrl(source.session.path), { cache: "no-store", signal });
  if (!response.ok) throw new Error("The session file could not be read.");
  if (Number(response.headers.get("content-length")) > DOCUMENT_SIZE_LIMIT)
    throw new Error("The document exceeds the reader's size limit.");
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > DOCUMENT_SIZE_LIMIT)
    throw new Error("The document exceeds the reader's size limit.");
  return bytes;
}

export async function documentVersion(bytes: Uint8Array) {
  const digest = await crypto.subtle.digest("SHA-256", new Uint8Array(bytes));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function snippet(text: string, start: number, length: number) {
  const left = Math.max(0, start - 82);
  const right = Math.min(text.length, start + length + 100);
  return `${left ? "…" : ""}${text.slice(left, right).trim()}${right < text.length ? "…" : ""}`;
}

export function matchingAnchors(
  text: string,
  query: string,
  locator: { page: number } | { line: number },
  limit: number,
) {
  const results: EvidenceAnchor[] = [];
  const haystack = text.toLowerCase();
  const needle = query.toLowerCase();
  if (!needle) return results;
  let offset = 0;
  while (results.length < limit) {
    const position = haystack.indexOf(needle, offset);
    if (position < 0) break;
    results.push({
      ...locator,
      quote: snippet(text, position, needle.length),
      match: text.slice(position, position + needle.length),
      offset: position,
    });
    offset = position + needle.length;
  }
  return results;
}

export function documentPrompt(source: DocumentSource, version: string, anchor: EvidenceAnchor) {
  return [
    "Review the following evidence excerpt in its document context. Distinguish the source text from your interpretation and identify any missing context.",
    JSON.stringify(
      {
        document: source.name,
        filePath: source.session?.agentPath,
        page: anchor.page,
        line: anchor.line,
        sha256: version,
        quote: anchor.quote.slice(0, 1800),
      },
      null,
      2,
    ),
  ].join("\n\n");
}
