import { randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import type { ServerResponse } from "node:http";
import path from "node:path";
import { readWorkbenchBundle } from "./catalog.js";
import { validBundlePath } from "./manifest.js";

const leases = new Map<string, { root: string; expires: number }>();
const mime: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".csv": "text/csv",
};
const sandbox = "allow-scripts allow-downloads allow-popups allow-popups-to-escape-sandbox";
const policy = [
  "default-src 'none'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "connect-src 'self'",
  "img-src 'self' blob: data:",
  "font-src 'self' data:",
  "worker-src 'self' blob:",
  "media-src 'self' blob:",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'self'",
  `sandbox ${sandbox}`,
].join("; ");

export async function openWorkbenchBundle(directory: string, key: string) {
  const bundle = await readWorkbenchBundle(directory, key);
  const packageRoot = await fs.realpath(bundle.root);
  const root = await fs.realpath(path.join(packageRoot, "dist"));
  if (root !== path.join(packageRoot, "dist")) throw new Error("Invalid package asset root");
  const token = randomBytes(24).toString("hex");
  const now = Date.now();
  for (const [key, lease] of leases) if (lease.expires <= now) leases.delete(key);
  if (leases.size >= 512) throw new Error("Too many active workbench frames");
  leases.set(token, { root, expires: now + 60 * 60_000 });
  return `/workbench-frame/${token}/${bundle.manifest.entry.slice("dist/".length)}`;
}

// A frame uses an opaque browser origin. Its short-lived URL grants only its
// own static assets, so module and map requests do not need host credentials.
export async function serveWorkbenchAsset(
  pathname: string,
  method: string | undefined,
  res: ServerResponse,
) {
  if (!pathname.startsWith("/workbench-frame/")) return false;
  try {
    const [, , token, ...parts] = pathname.split("/");
    const filename = parts.join("/");
    const lease = leases.get(token);
    if (
      !lease ||
      lease.expires <= Date.now() ||
      !validBundlePath(filename) ||
      (method !== "GET" && method !== "HEAD")
    )
      throw new Error("Invalid frame asset");
    const file = await fs.realpath(path.join(lease.root, filename));
    if (!file.startsWith(`${lease.root}${path.sep}`)) throw new Error("Asset outside package");
    const stat = await fs.stat(file);
    if (!stat.isFile()) throw new Error("Invalid asset");
    const type = mime[path.extname(file).toLowerCase()] || "application/octet-stream";
    res.writeHead(200, {
      "Content-Type": type,
      "Content-Length": stat.size,
      "Cache-Control": "private, no-store",
      "Content-Security-Policy": policy,
      "Referrer-Policy": "no-referrer",
      "Access-Control-Allow-Origin": "*",
      "Cross-Origin-Resource-Policy": "cross-origin",
    });
    if (method === "HEAD") res.end();
    else {
      const stream = createReadStream(file);
      res.once("close", () => stream.destroy());
      stream.on("error", () => res.destroy()).pipe(res);
    }
  } catch {
    res.writeHead(404, { "Cache-Control": "no-store" });
    res.end("Workbench asset unavailable");
  }
  return true;
}
