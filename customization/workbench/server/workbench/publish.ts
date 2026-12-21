import { lstat, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { installWorkbench } from "./catalog.js";

// This registry is deliberately independent of the personal CODEX_HOME.
export async function publishSidebar(source: string, sha?: string) {
  if (sha !== undefined && !/^[a-f0-9]{64}$/.test(sha))
    throw new Error("Expected the delivery archive SHA-256");
  if (!(await lstat(source)).isDirectory()) throw new Error("Expected a built package directory");
  const configured = process.env.HG_SIDEBAR_DIR;
  if (configured && !path.isAbsolute(configured))
    throw new Error("HG_SIDEBAR_DIR must be absolute");
  const root = configured || path.resolve(".run/sidebars");
  const key = await installWorkbench(source, root, false);
  const digest = await readFile(path.join(root, key + ".bundle", "digest"), "utf8");
  if (sha) {
    const dir = path.join(root, "bindings");
    await mkdir(dir, { recursive: true });
    const tmp = path.join(dir, randomUUID());
    await writeFile(tmp, digest, { flag: "wx" });
    await rename(tmp, path.join(dir, sha));
  }
  return { key, digest, archiveSha256: sha };
}
