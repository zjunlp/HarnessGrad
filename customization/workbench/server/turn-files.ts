import { createHash } from "node:crypto";
import fs, { type FileHandle } from "node:fs/promises";
import path from "node:path";
import { markdownLinks } from "./markdown-links.js";
import type { AttachmentStore } from "./attachments.js";
import { config } from "./config.js";
import { openDeliveryFile } from "./delivery.js";
import { deliveryFileName } from "./filesystem.js";
import { workspaceFile } from "./workspace-path.js";

const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const validId = (id: string) => typeof id === "string" && /^[A-Za-z0-9_-]{1,160}$/.test(id);
const allowed = (file: string) => file.split("/").every(deliveryFileName);
const unavailable = { status: "unavailable" } as const;

// Only keep files explicitly linked in assistant text. Commands, draft deltas,
// unrelated project files and attachment originals do not enter this history.
export function linkedFiles(text: string, workspace: string) {
  const files = new Set<string>();
  for (const href of markdownLinks(text)) {
    const local = workspaceFile(href, workspace, true);
    const resolved = local?.unavailable ? workspaceFile(href, "/work") : local;
    if (resolved && !resolved.unavailable && allowed(resolved.path)) files.add(resolved.path);
  }
  return files;
}

// Never size a buffer from a project file. Read a fixed extent from the
// validated descriptor and reject a move or in-place change during the read.
async function hashFile(
  file: string,
  handle: FileHandle,
  start = 0,
  target?: FileHandle,
  signal?: AbortSignal,
) {
  const before = await handle.stat({ bigint: true });
  const end = Number(before.size);
  if (!Number.isSafeInteger(end) || end < start) throw new Error("Invalid file size");
  const hash = createHash("sha256");
  let size = 0;
  if (end > start) {
    const stream = handle.createReadStream({ start, end: end - 1, autoClose: false });
    for await (const chunk of stream) {
      signal?.throwIfAborted();
      hash.update(chunk);
      size += chunk.length;
      if (target) await target.writeFile(chunk);
    }
  }
  const after = await fs.lstat(file, { bigint: true });
  if (
    size !== end - start ||
    after.dev !== before.dev ||
    after.ino !== before.ino ||
    after.ctimeNs !== before.ctimeNs ||
    after.size !== before.size ||
    after.nlink !== 1n ||
    (await fs.readlink("/proc/self/fd/" + handle.fd)) !== file
  )
    throw new Error("File changed");
  return { sha256: hash.digest("hex"), size };
}

async function projectDigest(file: string) {
  const handle = await openDeliveryFile(file);
  try {
    return (await hashFile(file, handle)).sha256;
  } finally {
    await handle.close();
  }
}

type Reason = "unreadable" | "concurrent" | "failed" | "storage" | "corrupt";
const missing = (reason: Reason) => ({ ...unavailable, reason });
// Each opaque record starts with the hash of the binding and either a reason
// or the content hash. The two digests and two newlines precede the raw body.
const bodyOffset = 2 * (digest("").length + 1);

type Capture = {
  threadId: string;
  turnId?: string;
  before: Map<string, string | null>;
  files: Set<string>;
  invalid?: Reason;
};

export class TurnFiles {
  private active = new Map<string, Capture>();
  private writing = 0;
  private pending = new Map<string, Promise<void>>();
  // If even a small marker cannot be written, keep its cause for this process.
  private storageErrors = new Map<string, Set<string>>();

  constructor(
    private readonly attachments: AttachmentStore,
    private readonly delivery: string,
  ) {}

  // A queued turn must not stage its inputs over the turn being archived.
  // Overlapping Codex jobs or panel writes have ambiguous provenance.
  async begin(threadId: string, externalActive = false) {
    while (this.pending.size) await this.settled();
    for (const other of this.active.values()) other.invalid = "concurrent";
    const capture: Capture = {
      threadId,
      before: new Map(),
      files: new Set(),
      invalid: externalActive || this.active.size || this.writing ? "concurrent" : undefined,
    };
    this.active.set(threadId, capture);
    return capture;
  }

  async edit<T>(action: () => Promise<T>) {
    while (this.pending.size) await this.settled();
    for (const capture of this.active.values()) capture.invalid = "concurrent";
    this.writing++;
    try {
      return await action();
    } finally {
      this.writing--;
    }
  }

  async settled() {
    await Promise.all(this.pending.values());
  }

  sealing(threadId: string, turnId: string) {
    return this.pending.get(JSON.stringify([threadId, turnId]));
  }

  // Inputs are already staged. The baseline lives only in host memory.
  async baseline(capture: Capture, cancelled: () => boolean) {
    const scan = async (relative: string): Promise<void> => {
      const dir = path.join(config.workspace, relative);
      if ((await fs.realpath(dir)) !== dir) throw new Error("Directory changed");
      for await (const entry of await fs.opendir(dir)) {
        if (capture.invalid || cancelled()) return;
        if (!deliveryFileName(entry.name)) continue;
        const key = path.join(relative, entry.name);
        if (entry.isDirectory()) await scan(key);
        else {
          const file = path.join(config.workspace, key);
          // A file we could not inspect must never be counted as newly created.
          capture.before.set(
            key,
            entry.isFile() ? await projectDigest(file).catch(() => null) : null,
          );
        }
      }
    };
    if (!capture.invalid)
      await scan("").catch(() => {
        capture.invalid = "unreadable";
      });
  }

  started(threadId: string, turnId: string) {
    const capture = this.active.get(threadId);
    if (!capture) {
      // An externally started turn may also mutate the same project.
      for (const other of this.active.values()) other.invalid = "concurrent";
      return;
    }
    if (capture.turnId && capture.turnId !== turnId) capture.invalid = "concurrent";
    else capture.turnId = turnId;
  }

  observe(threadId: string, turnId: string, item: any) {
    const capture = this.active.get(threadId);
    if (
      !capture ||
      capture.turnId !== turnId ||
      item?.type !== "agentMessage" ||
      typeof item.text !== "string"
    )
      return;
    try {
      for (const file of linkedFiles(item.text, config.workspace)) capture.files.add(file);
    } catch {
      capture.invalid = "unreadable";
    }
  }

  accepted(capture: Capture, turn: { id: string; status: string; items?: unknown[] }) {
    if (this.active.get(capture.threadId) !== capture) return;
    this.started(capture.threadId, turn.id);
    if (["completed", "failed", "interrupted"].includes(turn.status)) {
      for (const item of turn.items ?? []) this.observe(capture.threadId, turn.id, item);
      this.finish(capture.threadId, turn.id, turn.status === "completed");
    }
  }

  discard(capture: Capture) {
    if (this.active.get(capture.threadId) === capture) this.active.delete(capture.threadId);
  }

  reset() {
    this.active.clear();
  }

  finish(threadId: string, turnId: string, success: boolean) {
    const capture = this.active.get(threadId);
    if (!capture || !turnId || capture.turnId !== turnId) return;
    this.discard(capture);
    if (!capture.files.size || !validId(turnId)) return;
    if (!success) capture.invalid = "failed";
    const key = JSON.stringify([threadId, turnId]);
    // Disk or parsing failures must not roll back an accepted Codex message.
    const pending = this.persist(capture, turnId)
      .catch(() => {
        for (const file of capture.files)
          this.noteStorageError(threadId, this.key(threadId, turnId, file));
      })
      .finally(() => this.pending.delete(key));
    this.pending.set(key, pending);
  }

  private key(threadId: string, turnId: string, relative: string) {
    return digest(JSON.stringify([this.delivery, threadId, turnId, relative]));
  }

  private async directory(threadId: string, create = false) {
    if (!validId(threadId)) throw new Error("Unknown session");
    const parent = path.join(this.attachments.rootPath, threadId);
    if ((await fs.realpath(parent)) !== parent) throw new Error("Invalid session directory");
    const dir = path.join(parent, ".turn-files-" + this.delivery);
    if (create)
      await fs.mkdir(dir, { mode: 0o700 }).catch((error) => {
        if (error.code !== "EEXIST") throw error;
      });
    if ((await fs.realpath(dir)) !== dir) throw new Error("Invalid history directory");
    return dir;
  }

  private noteStorageError(thread: string, id: string) {
    const errors = this.storageErrors.get(thread) ?? new Set<string>();
    this.storageErrors.set(thread, errors);
    errors.add(id);
  }

  private async persist(capture: Capture, turnId: string) {
    if (!this.attachments.hasThread(capture.threadId)) return;
    const dir = await this.directory(capture.threadId, true);
    for (const file of capture.files) {
      const id = this.key(capture.threadId, turnId, file);
      const record = path.join(dir, id);
      const previous = capture.before.get(file);
      const source = path.join(config.workspace, file);
      // Do not stage a copy of an unchanged input, even temporarily.
      const sha =
        capture.invalid || previous === null ? null : await projectDigest(source).catch(() => null);
      const marker =
        capture.invalid ?? (sha === null ? "unreadable" : sha === previous ? "unchanged" : sha);
      let output: FileHandle | undefined;
      try {
        output = await fs.open(record, "wx", 0o600);
        await output.writeFile(id + "\n" + marker + "\n");
        if (sha && marker === sha) {
          const sourceHandle = await openDeliveryFile(source);
          try {
            const copy = await hashFile(source, sourceHandle, 0, output);
            if (copy.sha256 !== sha) throw new Error("Changed during copy");
          } finally {
            await sourceHandle.close();
          }
        }
        await output.sync();
      } catch (error) {
        if (!output && (error as NodeJS.ErrnoException).code === "EEXIST") continue;
        const reason =
          ["ENOSPC", "EDQUOT", "EROFS", "EIO", "EACCES"].includes(
            (error as NodeJS.ErrnoException).code ?? "",
          ) || !output
            ? "storage"
            : "unreadable";
        if (output) await fs.unlink(record).catch(() => {});
        try {
          await fs.writeFile(record, id + "\n" + reason + "\n", { flag: "wx", mode: 0o600 });
        } catch {
          this.noteStorageError(capture.threadId, id);
        }
      } finally {
        await output?.close();
      }
    }
  }

  async read(
    threadId: string,
    turnId: string,
    relative: string,
    downloadSha?: string,
    signal?: AbortSignal,
  ) {
    if (
      !validId(threadId) ||
      !validId(turnId) ||
      !allowed(relative) ||
      !this.attachments.hasThread(threadId)
    )
      return unavailable;
    const active = this.active.get(threadId);
    if (active?.turnId === turnId || this.sealing(threadId, turnId))
      return { status: "pending" } as const;
    const id = this.key(threadId, turnId, relative);
    if (this.storageErrors.get(threadId)?.has(id)) return missing("storage");
    let handle: FileHandle | undefined;
    try {
      const file = path.join(await this.directory(threadId), id);
      handle = await openDeliveryFile(file);
      const header = Buffer.alloc(bodyOffset);
      const { bytesRead } = await handle.read(header, 0, header.length, 0);
      const [binding, tag, end] = header.toString("utf8", 0, bytesRead).split("\n");
      if (binding !== id || end !== "") return missing("corrupt");
      if (bytesRead < bodyOffset) {
        if (tag === "unchanged") return { status: "unchanged" } as const;
        if (tag === "storage" || tag === "unreadable" || tag === "concurrent" || tag === "failed")
          return missing(tag);
        return missing("corrupt");
      }
      const info = await hashFile(file, handle, bodyOffset, undefined, signal);
      if (info.sha256 !== tag) return missing("corrupt");
      // Only an exact download request may take ownership of the verified
      // descriptor. The live project path is never opened on a history read.
      const stream =
        downloadSha === tag ? handle.createReadStream({ start: bodyOffset }) : undefined;
      if (stream) handle = undefined;
      return { status: "saved", ...info, stream } as const;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? unavailable : missing("corrupt");
    } finally {
      await handle?.close();
    }
  }

  async remove(threadId: string, turnId: string, relative: string, sha256: string) {
    const record = await this.read(threadId, turnId, relative);
    if (record.status !== "saved" || record.sha256 !== sha256) throw new Error("No matching file");
    await fs.unlink(
      path.join(await this.directory(threadId), this.key(threadId, turnId, relative)),
    );
  }

  async removeThread(threadId: string) {
    await this.settled();
    this.storageErrors.delete(threadId);
    const dir = await this.directory(threadId).catch((e) => {
      if (e.code !== "ENOENT") throw e;
    });
    if (!dir) return;
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      if (entry.isFile() && /^[a-f0-9]{64}$/.test(entry.name))
        await fs.unlink(path.join(dir, entry.name));
    }
    await fs.rmdir(dir).catch(() => {});
  }
}
