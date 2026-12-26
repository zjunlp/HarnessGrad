import { createHash, randomBytes } from "node:crypto";
import { Zip, ZipPassThrough } from "fflate";
import { deliveryFileName } from "./filesystem.js";
import type { TurnFiles } from "./turn-files.js";

type History = Pick<TurnFiles, "read">;
type Member = { path: string; sha256: string; size: number };
type Archive = { threadId: string; turnId: string; files: Member[]; size: number };

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

// As in the native workbench, keep UTF-8 names intact, refusing aliases of
// files or parent directories on case-insensitive or normalizing filesystems.
type Names = Map<string, { name: string; children?: Names }>;
function addName(names: Names, path: string) {
  if (Buffer.byteLength(path) >= 4096) return false;
  const parts = path.split("/");
  let siblings = names;
  for (const [i, name] of parts.entries()) {
    const normalized = name.normalize("NFKC");
    if (
      !deliveryFileName(name) ||
      !deliveryFileName(normalized) ||
      /[<>"|?*]/.test(normalized) ||
      /^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9]) *(?:\.|$)/i.test(normalized)
    )
      return false;
    const key = normalized.toUpperCase();
    const previous = siblings.get(key);
    if (i === parts.length - 1) {
      if (previous) return false;
      siblings.set(key, { name });
    } else if (previous) {
      if (previous.name !== name || !previous.children) return false;
      siblings = previous.children;
    } else {
      const children: Names = new Map();
      siblings.set(key, { name, children });
      siblings = children;
    }
  }
  return true;
}

export async function turnArchive(history: History, request: unknown, signal: AbortSignal) {
  if (
    !record(request) ||
    Object.keys(request).length !== 3 ||
    typeof request.threadId !== "string" ||
    typeof request.turnId !== "string" ||
    !Array.isArray(request.files)
  )
    return 400;
  const { threadId, turnId } = request;
  const paths = new Map<string, string>();
  for (const item of request.files) {
    if (
      !record(item) ||
      Object.keys(item).length !== 2 ||
      typeof item.path !== "string" ||
      typeof item.sha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(item.sha256)
    )
      return 400;
    const { path, sha256 } = item;
    if (paths.has(path) && paths.get(path) !== sha256) return 409;
    paths.set(path, sha256);
    if (paths.size >= 0xffff) return 413;
  }
  if (paths.size < 2) return 400;
  const files: Member[] = [];
  const names: Names = new Map();
  // ZIP32 end record, then each local header, data descriptor, central
  // directory entry and two copies of its UTF-8 name. No comments or ZIP64.
  let size = 22;
  for (const [path, sha256] of paths) {
    signal.throwIfAborted();
    if (!addName(names, path)) return 422;
    const file = await history.read(threadId, turnId, path, undefined, signal);
    if (file.status !== "saved" || file.sha256 !== sha256) return 409;
    size += 30 + 16 + 46 + 2 * Buffer.byteLength(path) + file.size;
    if (size >= 0xffffffff) return 413;
    files.push({ path, sha256, size: file.size });
  }
  return { threadId, turnId, files, size };
}

// Retain only a verified manifest while the browser switches from a same-
// origin POST to a native download. No descriptors or file bytes are held.
// A new request replaces any unused ticket for this private workbench.
export function archiveTickets() {
  let pending: { token: string; archive: Archive; timer: NodeJS.Timeout } | undefined;
  function clear() {
    clearTimeout(pending?.timer);
    pending = undefined;
  }
  return {
    clear,
    issue(archive: Archive, timeout: number) {
      clear();
      const token = randomBytes(32).toString("base64url");
      pending = { token, archive, timer: setTimeout(clear, timeout).unref() };
      return token;
    },
    take(token: string) {
      if (!pending || pending.token !== token) return;
      const { archive } = pending;
      clear();
      return archive;
    },
  };
}

// Unlike the native SQLite transaction, records can disappear between the
// POST and GET. Re-open only the bound private record, verify it again and
// abort without an end record if anything changes, even mid-transfer.
export async function* archiveChunks(history: History, archive: Archive, signal: AbortSignal) {
  const pending: Uint8Array[] = [];
  const zip = new Zip((error, chunk) => {
    if (error) throw error;
    if (chunk.byteLength) pending.push(chunk);
  });
  const changed = () => new Error("Snapshot unavailable");
  for (const { path, sha256, size } of archive.files) {
    signal.throwIfAborted();
    const file = await history.read(archive.threadId, archive.turnId, path, sha256, signal);
    if (file.status !== "saved" || !file.stream) throw changed();
    try {
      if (file.size !== size || file.sha256 !== sha256) throw changed();
      const hash = createHash("sha256");
      const entry = new ZipPassThrough(path);
      entry.os = 3;
      entry.attrs = 0o100600 << 16;
      entry.mtime = new Date(2000, 0, 1);
      zip.add(entry);
      for await (const chunk of file.stream) {
        signal.throwIfAborted();
        if (entry.size + chunk.length > size) throw changed();
        hash.update(chunk);
        entry.push(chunk);
        yield* pending.splice(0);
      }
      if (entry.size !== size || hash.digest("hex") !== sha256) throw changed();
      entry.push(new Uint8Array(), true);
      yield* pending.splice(0);
    } finally {
      file.stream.destroy();
    }
  }
  signal.throwIfAborted();
  zip.end();
  yield* pending;
}
