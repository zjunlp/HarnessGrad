import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import os from "node:os";
import { codexHome, config } from "./config.js";
import { readDeliveryFile } from "./delivery.js";
import { uploadSizeLabel } from "./upload-limits.js";

const hidden = new Set([".git", "node_modules", "dist", "build", ".next", "coverage"]);

// Project instructions, dotfiles (including .agents and .codex), and UI metadata
// must stay out of both the project file browser and the attachment store.
export function deliveryFileName(name: string) {
  return (
    typeof name === "string" &&
    name.length > 0 &&
    Buffer.byteLength(name) <= 255 &&
    Buffer.from(name).toString("utf8") === name &&
    name === name.trim() &&
    !name.startsWith(".") &&
    !hidden.has(name) &&
    !/[\/\\:\p{Cc}\p{Bidi_Control}\u2028\u2029\uFFFD]|[. ]$/u.test(name) &&
    !/^(?:AGENTS(?:\.override|\.local)?|CLAUDE(?:\.local)?|GEMINI|CONTEXT)\.md$/i.test(name) &&
    !/^(?:auth\.json|credentials\.json|config\.toml|history\.sqlite(?:-wal|-shm|-journal)?)$/i.test(
      name,
    ) &&
    !/^(?:node_modules|__pycache__|(?:site|user)customize(?:\.py[co]?)?)$/i.test(name)
  );
}
const readContents = config.delivery ? readDeliveryFile : fs.readFile;
const MAX_TEXT_FILE_SIZE = 10 * 1024 * 1024;
const uploadTemporaryPrefix = ".codex-web-upload-";
const uploadTemporaryName = /^\.codex-web-upload-[0-9a-f-]{36}\.tmp$/i;
const textExtensions = new Set([
  ".txt",
  ".md",
  ".mdx",
  ".json",
  ".jsonc",
  ".json5",
  ".jsonl",
  ".ndjson",
  ".ipynb",
  ".yaml",
  ".yml",
  ".xml",
  ".csv",
  ".tsv",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".ts",
  ".tsx",
  ".py",
  ".pyi",
  // .NET source, project files and templates.
  ".cs",
  ".csx",
  ".csproj",
  ".cake",
  ".fs",
  ".fsi",
  ".fsx",
  ".fsproj",
  ".vb",
  ".vbs",
  ".vbproj",
  ".sln",
  ".slnx",
  ".props",
  ".targets",
  ".resx",
  ".razor",
  ".cshtml",
  ".vbhtml",
  ".xaml",
  ".axaml",
  ".nuspec",
  ".rs",
  ".go",
  ".java",
  ".c",
  ".cc",
  ".cpp",
  ".cxx",
  ".h",
  ".hh",
  ".hpp",
  ".hxx",
  ".m",
  ".mm",
  ".css",
  ".scss",
  ".sass",
  ".less",
  ".html",
  ".htm",
  ".sh",
  ".bash",
  ".zsh",
  ".fish",
  ".toml",
  ".ini",
  ".conf",
  ".cfg",
  ".config",
  ".properties",
  ".cmake",
  ".gradle",
  ".tf",
  ".tfvars",
  ".hcl",
  ".nix",
  ".lock",
  ".log",
  ".sql",
  ".graphql",
  ".gql",
  ".vue",
  ".svelte",
  ".kt",
  ".kts",
  ".swift",
  ".rb",
  ".php",
  ".scala",
  ".lua",
  ".groovy",
  ".dart",
  ".ex",
  ".exs",
  ".erl",
  ".hrl",
  ".hs",
  ".lhs",
  ".clj",
  ".cljs",
  ".cljc",
  ".edn",
  ".ml",
  ".mli",
  ".pl",
  ".pm",
  ".jl",
  ".zig",
  ".nim",
  ".tcl",
  ".asm",
  ".s",
  ".r",
  ".ps1",
  ".bat",
  ".cmd",
  ".diff",
  ".patch",
  ".proto",
  ".http",
  ".rest",
  ".rst",
  ".adoc",
  ".tex",
  ".typ",
]);
const textNames = new Set([
  "dockerfile",
  "makefile",
  "procfile",
  "gemfile",
  "rakefile",
  "license",
  "readme",
  ".gitignore",
  ".gitattributes",
  ".gitmodules",
  ".dockerignore",
  ".editorconfig",
  ".prettierrc",
  ".prettierignore",
  ".eslintrc",
  ".eslintignore",
  ".npmrc",
  ".nvmrc",
]);
const canPreviewText = (file: string) => {
  const name = path.basename(file).toLowerCase();
  return (
    textNames.has(name) ||
    name === ".env" ||
    name.startsWith(".env.") ||
    textExtensions.has(path.extname(name))
  );
};
export const imageMime = new Map([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".gif", "image/gif"],
  [".webp", "image/webp"],
  [".svg", "image/svg+xml"],
  [".bmp", "image/bmp"],
  [".avif", "image/avif"],
]);

export class UploadTooLargeError extends Error {
  constructor(limit: number) {
    super(`Upload exceeds ${uploadSizeLabel(limit)} limit`);
  }
}

export class WorkspaceFs {
  private root = "";
  private base = "";
  private start = "";
  private selected = false;
  constructor(
    private requestedRoot: string,
    selected = false,
    private sessionFiles = false,
  ) {
    this.selected = selected;
  }

  private internal(relative: string) {
    if (config.delivery) return relative !== "" && !relative.split("/").every(deliveryFileName);
    return relative
      .replaceAll("\\", "/")
      .split("/")
      .some(
        (part) =>
          uploadTemporaryName.test(part) ||
          (this.sessionFiles && (part.startsWith(".codex-web-") || part.startsWith(".manifest-"))),
      );
  }

  async init() {
    if (config.delivery) {
      const allowed = this.sessionFiles
        ? path.dirname(this.requestedRoot) === path.join(codexHome, "web-ui") &&
          /^[A-Za-z0-9_-]{1,160}$/.test(path.basename(this.requestedRoot))
        : this.requestedRoot === config.workspace;
      if (!allowed) throw new Error("Workspace is locked to this delivery");
    }
    this.root = await fs.realpath(this.requestedRoot);
    if (!(await fs.stat(this.root)).isDirectory()) throw new Error("Workspace must be a directory");
    if (config.delivery) {
      if (this.root !== this.requestedRoot) throw new Error("Workspace path changed");
      this.base = this.start = this.root;
      this.selected = true;
      return;
    }
    this.base = path.parse(this.root).root;
    this.start = this.root;
    try {
      const home = await fs.realpath(os.homedir());
      if (this.inside(this.base, home)) this.start = home;
    } catch {
      /* Use the current directory when the home directory is unavailable. */
    }
  }
  get path() {
    return this.root;
  }
  get basePath() {
    return this.base;
  }
  get browseStart() {
    return this.start;
  }
  get isSelected() {
    return this.selected;
  }

  /** An immutable request scope; never change another browser's workspace. */
  async scoped(candidate: string) {
    const scope = new WorkspaceFs(candidate, true);
    await scope.init();
    return scope;
  }

  private inside(parent: string, candidate: string) {
    const relative = path.relative(parent, candidate);
    return (
      relative === "" ||
      (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
    );
  }

  private async safeFrom(parent: string, relative = "", existing = true) {
    if (path.isAbsolute(relative)) throw new Error("Absolute paths are not allowed");
    const candidate = path.resolve(parent, relative);
    const resolved = existing ? await fs.realpath(candidate) : candidate;
    if (!this.inside(parent, resolved)) throw new Error("Path escapes allowed workspace root");
    return resolved;
  }

  private async safe(relative = "", existing = true) {
    if (config.delivery) {
      if (this.internal(relative) || (await fs.realpath(this.root)) !== this.root)
        throw new Error("Path is unavailable in this delivery");
      let current = this.root;
      // Check each component without following links, including links back into
      // the workspace which could otherwise alias protected files.
      for (const name of relative ? relative.split("/") : []) {
        current = path.join(current, name);
        const stat = await fs.lstat(current);
        if (!stat.isDirectory() && !(stat.isFile() && stat.nlink === 1))
          throw new Error("Links and special files are unavailable in this delivery");
      }
      return current;
    }
    if (this.internal(relative))
      throw new Error("Internal attachment metadata is managed by Codex Web");
    return this.safeFrom(this.root, relative, existing);
  }

  async resolveWorkspace(input: string) {
    if (config.delivery) throw new Error("Workspace is locked to this delivery");
    const value = input;
    if (!value.trim()) throw new Error("Enter a folder path");
    const expanded =
      value === "~"
        ? os.homedir()
        : /^~[\\/]/.test(value)
          ? path.join(os.homedir(), value.slice(2))
          : value;
    const resolved = await fs.realpath(
      path.isAbsolute(expanded) ? expanded : path.resolve(this.base, expanded),
    );
    if (!(await fs.stat(resolved)).isDirectory()) throw new Error("Choose a directory");
    const base = path.parse(resolved).root;
    return { path: path.relative(base, resolved).replaceAll("\\", "/"), absolute: resolved, base };
  }

  async listWorkspaces(relative = "", showHidden = false) {
    const { absolute: dir } = await this.resolveWorkspace(relative || this.base);
    const entries = await fs.readdir(dir, { withFileTypes: true });
    const folders = [];
    for (const entry of entries) {
      if (!showHidden && (hidden.has(entry.name) || entry.name.startsWith("."))) continue;
      let directory = entry.isDirectory();
      if (entry.isSymbolicLink()) {
        try {
          directory = (await fs.stat(path.join(dir, entry.name))).isDirectory();
        } catch {
          directory = false;
        }
      }
      if (directory)
        folders.push({
          name: entry.name,
          path: path.join(dir, entry.name).replaceAll("\\", "/"),
          type: "directory" as const,
        });
    }
    return folders.sort((a, b) => a.name.localeCompare(b.name));
  }

  async list(relative = "") {
    const dir = await this.safe(relative);
    const entries = [];
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      if (hidden.has(entry.name) || this.internal(entry.name)) continue;
      if (config.delivery && entry.isFile() && !(await this.singleFile(dir, entry.name))) continue;
      entries.push(entry);
    }
    return entries
      .map((entry) => ({
        name: entry.name,
        path: path.posix.join(relative.replaceAll("\\", "/"), entry.name),
        type: entry.isDirectory() ? "directory" : entry.isFile() ? "file" : "other",
      }))
      .filter((entry) => entry.type !== "other")
      .sort((a, b) =>
        a.type === b.type ? a.name.localeCompare(b.name) : a.type === "directory" ? -1 : 1,
      );
  }

  private async singleFile(directory: string, name: string) {
    try {
      const stat = await fs.lstat(path.join(directory, name));
      return stat.isFile() && stat.nlink === 1;
    } catch {
      return false;
    }
  }

  async read(relative: string) {
    const file = await this.safe(relative);
    const stat = await fs.stat(file);
    if (!stat.isFile()) throw new Error("Not a file");
    const mime = imageMime.get(path.extname(file).toLowerCase());
    if (mime)
      return {
        path: relative.replaceAll("\\", "/"),
        size: stat.size,
        previewable: true,
        kind: "image" as const,
        mime,
      };
    if (!canPreviewText(file))
      return {
        path: relative,
        size: stat.size,
        previewable: false,
        kind: "binary" as const,
        reason: "Preview is available only for images, common text and code files",
      };
    if (stat.size > MAX_TEXT_FILE_SIZE)
      return {
        path: relative,
        size: stat.size,
        previewable: false,
        reason: "Text file exceeds 10 MB preview limit",
      };
    const buffer = await readContents(file);
    if (buffer.subarray(0, 8000).includes(0))
      return {
        path: relative,
        size: stat.size,
        previewable: false,
        reason: "Binary content cannot be previewed as text",
      };
    return {
      path: relative,
      content: buffer.toString("utf8"),
      revision: crypto.createHash("sha256").update(buffer).digest("hex"),
      size: stat.size,
      previewable: true,
      kind: "text" as const,
      mime: "text/plain; charset=utf-8",
    };
  }

  /** Resolve a regular workspace file for an HTTP download without reading it into memory. */
  async download(relative: string) {
    const file = await this.safe(relative);
    const stat = await fs.stat(file);
    if (!stat.isFile()) throw new Error("Not a file");
    return {
      path: file,
      name: path.basename(file),
      size: stat.size,
      mime: imageMime.get(path.extname(file).toLowerCase()) || "application/octet-stream",
    };
  }

  async write(relative: string, content: string, revision?: string) {
    if (Buffer.byteLength(content, "utf8") > MAX_TEXT_FILE_SIZE)
      throw new Error("File exceeds 10 MB edit limit");
    const file = await this.safe(relative);
    const stat = await fs.stat(file);
    if (!stat.isFile()) throw new Error("Not a file");
    if (!canPreviewText(file)) throw new Error("Only common text and code files can be edited");
    if (
      revision &&
      crypto
        .createHash("sha256")
        .update(await readContents(file))
        .digest("hex") !== revision
    )
      throw new Error(
        "File changed on disk. Reopen it before saving to avoid overwriting newer changes.",
      );
    const temporary = path.join(path.dirname(file), `.codex-web-${crypto.randomUUID()}.tmp`);
    try {
      await fs.writeFile(temporary, content, { encoding: "utf8", flag: "wx", mode: stat.mode });
      if (config.delivery) await this.safe(relative);
      await fs.rename(temporary, file);
    } finally {
      await fs.rm(temporary, { force: true });
    }
    return this.read(relative);
  }

  async search(query: string) {
    const needle = query.trim().toLowerCase().slice(0, 200);
    if (!needle) return { entries: [], truncated: false };
    const pending = [""];
    const entries: Array<{ name: string; path: string; type: "file" }> = [];
    let scanned = 0;
    const deadline = Date.now() + 250;
    while (pending.length) {
      const relative = pending.shift()!;
      try {
        const directory = await fs.opendir(await this.safe(relative));
        for await (const entry of directory) {
          if (++scanned > 5000 || Date.now() > deadline || entries.length >= 100)
            return { entries, truncated: true };
          if (hidden.has(entry.name) || this.internal(entry.name) || entry.isSymbolicLink())
            continue;
          const name = path.posix.join(relative, entry.name);
          if (entry.isDirectory()) pending.push(name);
          else if (
            entry.isFile() &&
            name.toLowerCase().includes(needle) &&
            (!config.delivery || (await this.singleFile(directory.path, entry.name)))
          )
            entries.push({ name: entry.name, path: name, type: "file" });
        }
      } catch {
        /* An inaccessible directory should not hide other matches. */
      }
    }
    return { entries, truncated: false };
  }

  async upload(directory: string, name: string, encoded: string) {
    const limit = config.maxLegacyFileUploadBytes;
    if (encoded.length > Math.ceil(limit / 3) * 4) throw new UploadTooLargeError(limit);
    if (encoded && (encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)))
      throw new Error("Invalid base64 upload data");
    const buffer = Buffer.from(encoded, "base64");
    if (buffer.length > limit) throw new UploadTooLargeError(limit);
    return this.uploadStream(directory, name, [buffer]);
  }

  async uploadStream(
    directory: string,
    name: string,
    body: AsyncIterable<Buffer> | Iterable<Buffer>,
  ) {
    if (this.internal(name)) throw new Error("Reserved upload filename");
    if (!name || name === "." || name === ".." || /[\/\\\0]/.test(name))
      throw new Error("Invalid upload filename");
    const parent = await this.safe(directory);
    const stat = await fs.stat(parent);
    if (!stat.isDirectory()) throw new Error("Upload destination is not a directory");
    const file = path.join(parent, name);
    if (!this.inside(this.root, file)) throw new Error("Upload escapes workspace root");
    const temporary = path.join(parent, `${uploadTemporaryPrefix}${crypto.randomUUID()}.tmp`);
    const handle = await fs.open(temporary, "wx");
    const limit = config.maxFileUploadBytes;
    // A streamed upload can span a whole agent turn. Never publish or clean
    // up a different file if the directory or temporary name was replaced.
    let original: typeof stat | undefined;
    const ownsTemporary = async () => {
      if (!original) return false;
      try {
        await this.safe(directory);
        const current = await fs.lstat(temporary);
        return current.dev === original.dev && current.ino === original.ino;
      } catch {
        return false;
      }
    };
    let size = 0;
    try {
      try {
        if (config.delivery) original = await handle.stat();
        for await (const chunk of body) {
          size += chunk.length;
          if (size > limit) throw new UploadTooLargeError(limit);
          await handle.writeFile(chunk);
        }
      } finally {
        await handle.close();
      }
      if (config.delivery ? !(await ownsTemporary()) : (await this.safe(directory)) !== parent)
        throw new Error("Upload destination changed");
      // The final name is published only after all bytes are written, with no overwrite.
      await fs.link(temporary, file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST")
        throw new Error("A file with this name already exists");
      throw error;
    } finally {
      if (!config.delivery || (await ownsTemporary())) await fs.rm(temporary, { force: true });
    }
    return { path: path.posix.join(directory.replaceAll("\\", "/"), name), size };
  }

  async create(directory: string, name: string) {
    if (this.internal(name)) throw new Error("Reserved session filename");
    if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\\"))
      throw new Error("Invalid filename");
    const parent = await this.safe(directory);
    const stat = await fs.stat(parent);
    if (!stat.isDirectory()) throw new Error("File destination is not a directory");
    const file = path.join(parent, name);
    if (!this.inside(this.root, file)) throw new Error("File escapes workspace root");
    try {
      await fs.writeFile(file, "", { encoding: "utf8", flag: "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST")
        throw new Error("A file with this name already exists");
      throw error;
    }
    return this.read(path.posix.join(directory.replaceAll("\\", "/"), name));
  }

  async delete(relative: string) {
    if (config.delivery) await this.safe(relative);
    if (this.internal(relative))
      throw new Error("Internal attachment metadata is managed by Codex Web");
    if (!relative || path.isAbsolute(relative)) throw new Error("Invalid file path");
    const candidate = path.resolve(this.root, relative);
    if (!this.inside(this.root, candidate)) throw new Error("Path escapes workspace root");
    const parent = await fs.realpath(path.dirname(candidate));
    if (!this.inside(this.root, parent)) throw new Error("Path escapes workspace root");
    const stat = await fs.lstat(candidate);
    if (stat.isSymbolicLink() || !stat.isFile())
      throw new Error("Only regular files can be deleted");
    await fs.unlink(candidate);
    return { path: relative.replaceAll("\\", "/") };
  }
}
