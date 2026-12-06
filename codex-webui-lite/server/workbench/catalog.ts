import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import {
  isAppWorkbench,
  parseWorkbenchManifest,
  validBundlePath,
  validWorkbenchKey,
  workbenchKey,
  type AppWorkbench,
  type WorkbenchCatalog,
} from "./manifest.js";

const MAX_MANIFEST_BYTES = 32 * 1024;
const DEFAULT_FILE = "default";
const bundleName = (key: string) => `${key}.bundle`;

async function readText(file: string, maximum: number) {
  const handle = await fs.open(file, "r");
  try {
    const stats = await handle.stat();
    if (!stats.isFile() || stats.size > maximum) throw new Error("Invalid file or file too large");
    const contents = Buffer.alloc(stats.size + 1);
    const { bytesRead } = await handle.read(contents, 0, contents.length, 0);
    if (stats.size !== bytesRead) throw new Error("File changed while being read");
    return contents.toString("utf8", 0, bytesRead);
  } finally {
    await handle.close();
  }
}

async function readManifest(file: string) {
  return parseWorkbenchManifest(JSON.parse(await readText(file, MAX_MANIFEST_BYTES)));
}

export async function readWorkbenchCatalog(directory: string): Promise<WorkbenchCatalog> {
  const entries = await fs.readdir(directory, { withFileTypes: true }).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return [];
  });
  const plugins = [];
  let invalidCount = 0;
  for (const entry of entries.sort((a, b) =>
    a.name.localeCompare(b.name, "en", { numeric: true }),
  )) {
    const bundled = entry.name.endsWith(".bundle");
    const extension = bundled ? ".bundle" : ".json";
    if (!entry.name.endsWith(extension)) continue;
    const key = entry.name.slice(0, -extension.length);
    if (!validWorkbenchKey(key)) continue;
    try {
      if (bundled) {
        if (!entry.isDirectory()) throw new Error("Expected a package directory");
        const bundle = await readWorkbenchBundle(directory, key);
        plugins.push(bundle.manifest);
      } else {
        if (!entry.isFile()) throw new Error("Expected a manifest file");
        const plugin = await readManifest(path.join(directory, entry.name));
        if (isAppWorkbench(plugin) || workbenchKey(plugin) !== key)
          throw new Error("Manifest name mismatch");
        plugins.push(plugin);
      }
    } catch {
      invalidCount++;
    }
  }
  const preferred = await readText(path.join(directory, DEFAULT_FILE), 128).catch((error) => {
    if (error.code !== "ENOENT") invalidCount++;
    return "";
  });
  const defaultPlugin = plugins.some((plugin) => workbenchKey(plugin) === preferred.trim())
    ? preferred.trim()
    : null;
  return { plugins, defaultPlugin, invalidCount };
}

async function markDefault(directory: string, key: string) {
  const temporary = path.join(directory, `.default-${randomUUID()}`);
  try {
    await fs.writeFile(temporary, `${key}\n`, { flag: "wx" });
    await fs.rename(temporary, path.join(directory, DEFAULT_FILE));
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

export async function readWorkbenchBundle(directory: string, key: string) {
  if (!validWorkbenchKey(key)) throw new Error("Invalid package identifier");
  const root = path.join(directory, bundleName(key));
  if (!(await fs.lstat(root)).isDirectory()) throw new Error("Invalid package directory");
  const manifest = await readManifest(path.join(root, "plugin.json"));
  if (!isAppWorkbench(manifest) || workbenchKey(manifest) !== key)
    throw new Error("Invalid package identity");
  if (!(await fs.lstat(path.join(root, manifest.entry))).isFile())
    throw new Error("Invalid package entry");
  return { root, manifest };
}

async function installApp(source: string, directory: string, manifest: AppWorkbench) {
  const key = workbenchKey(manifest);
  const destination = path.join(directory, bundleName(key));
  const temporary = await fs.mkdtemp(path.join(directory, ".bundle-"));
  const normalized = JSON.stringify(manifest);
  const digest = createHash("sha256").update(normalized);
  let count = 0;
  let bytes = 0;
  const copyAssets = async (relative: string) => {
    if (!validBundlePath(relative)) throw new Error(`Invalid package asset ${relative}`);
    const input = path.join(source, relative);
    const output = path.join(temporary, relative);
    const stat = await fs.lstat(input);
    if (++count > 1500) throw new Error("Too many package files");
    if (stat.isDirectory()) {
      await fs.mkdir(output);
      for (const name of (await fs.readdir(input)).sort()) await copyAssets(`${relative}/${name}`);
    } else if (stat.isFile()) {
      bytes += stat.size;
      if (bytes > 64 * 1024 * 1024) throw new Error("Package exceeds 64 MiB");
      const file = await fs.open(input, constants.O_RDONLY | constants.O_NOFOLLOW);
      let content: Buffer;
      try {
        const opened = await file.stat();
        if (
          !opened.isFile() ||
          opened.ino !== stat.ino ||
          opened.dev !== stat.dev ||
          opened.size !== stat.size
        ) {
          throw new Error("Package changed while being installed");
        }
        content = Buffer.alloc(stat.size + 1);
        const { bytesRead } = await file.read(content, 0, content.length, 0);
        if (bytesRead !== stat.size) throw new Error("Package changed while being installed");
        content = content.subarray(0, bytesRead);
      } finally {
        await file.close();
      }
      digest.update(JSON.stringify([relative, createHash("sha256").update(content).digest("hex")]));
      await fs.writeFile(output, content);
    } else {
      throw new Error(`Expected regular file or directory at ${relative}`);
    }
  };
  try {
    await copyAssets("dist");
    if (!(await fs.lstat(path.join(temporary, manifest.entry))).isFile())
      throw new Error("Package HTML entry is missing");
    const hash = digest.digest("hex");
    await fs.writeFile(path.join(temporary, "plugin.json"), normalized);
    await fs.writeFile(path.join(temporary, "digest"), hash);
    try {
      await fs.rename(temporary, destination);
    } catch (error) {
      if (!["ENOTEMPTY", "EEXIST"].includes((error as NodeJS.ErrnoException).code || ""))
        throw error;
      const existing = await readWorkbenchBundle(directory, key);
      if ((await readText(path.join(existing.root, "digest"), 64)) !== hash) {
        throw new Error(`${key} already has different content. Publish a new version.`);
      }
    }
  } finally {
    await fs.rm(temporary, { recursive: true, force: true });
  }
  return key;
}

export async function installWorkbench(source: string, directory: string, makeDefault: boolean) {
  if ((await fs.stat(source)).isDirectory()) {
    const manifest = await readManifest(path.join(source, "plugin.json"));
    if (!isAppWorkbench(manifest)) throw new Error("Expected a domain-workbench.v1 package");
    await fs.mkdir(directory, { recursive: true });
    const key = await installApp(source, directory, manifest);
    if (makeDefault) await markDefault(directory, key);
    return key;
  }
  const manifest = await readManifest(source);
  if (isAppWorkbench(manifest))
    throw new Error("Install the package directory containing plugin.json and dist/");
  const key = workbenchKey(manifest);
  const content = `${JSON.stringify(manifest)}\n`;
  const filename = path.join(directory, `${key}.json`);
  await fs.mkdir(directory, { recursive: true });
  const temp = path.join(directory, `.install-${randomUUID()}`);
  try {
    await fs.writeFile(temp, content, { flag: "wx" });
    try {
      await fs.link(temp, filename);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const existing = await readManifest(filename);
      if (JSON.stringify(existing) !== JSON.stringify(manifest))
        throw new Error(`${key} already has different content. Publish a new version.`);
    }
    if (makeDefault) await markDefault(directory, key);
  } finally {
    await fs.rm(temp, { force: true });
  }
  return key;
}
