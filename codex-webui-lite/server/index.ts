import http from "node:http";
import crypto from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { codexHome, config, route } from "./config.js";
import { ensureWebInstructions } from "./web-instructions.js";
import { UploadTooLargeError, WorkspaceFs } from "./filesystem.js";
import { CodexClient } from "./codex/client.js";
import { AttachmentStore } from "./attachments.js";
import { EventHub } from "./event-hub.js";
import { streamEvents } from "./event-stream.js";
import { CodexController } from "./controller.js";
import { WebUiSettings } from "./settings.js";
import { acceptedEncodings, fileHeaders, writeRequestError } from "./http-policy.js";
import { uploadSizeLabel } from "./upload-limits.js";
import { readWorkbenchBundle, readWorkbenchCatalog } from "./workbench/catalog.js";
import { openWorkbenchBundle, serveWorkbenchAsset } from "./workbench/packages.js";
import { coastalRanges } from "./workbench/coastal-contract.js";
import { coastalCatalog, coastalReadings, validStation } from "./workbench/coastal.js";
import { BlenderOperationError, BlenderRuntime } from "./workbench/blender-runtime.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
await ensureWebInstructions();
let workspaceFs = new WorkspaceFs(config.workspace, config.workspaceExplicit);
try {
  await workspaceFs.init();
} catch (error) {
  if (!config.workspaceExplicit) throw error;
  console.warn(`Ignoring invalid CODEX_WEB_DEFAULT_WORKSPACE (${config.workspace}):`, error);
  workspaceFs = new WorkspaceFs(os.homedir());
  await workspaceFs.init();
}
const attachmentStore = new AttachmentStore();
await attachmentStore.init();
const settings = new WebUiSettings();
await settings.init();
const codex = new CodexClient(workspaceFs.path);
const events = new EventHub();
const meta = () => ({
  workspace: workspaceFs.path,
  workspaceBase: workspaceFs.basePath,
  workspaceStart: workspaceFs.browseStart,
  workspaceSelected: workspaceFs.isSelected,
  sessionFilesRoot: attachmentStore.rootPath,
  basePath: config.basePath,
  codexVersion: codex.userAgent,
  uploadLimits: config.uploadLimits,
});
const controller = new CodexController(codex, workspaceFs, attachmentStore, events, meta, settings);
const blender = new BlenderRuntime(path.join(codexHome, "web-ui", "blender-projects"), route);
const vite = config.dev
  ? await (
      await import("vite")
    ).createServer({ root, server: { middlewareMode: true }, appType: "spa" })
  : null;
const mime: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".json": "application/json",
};
const generatedImagesRoot = path.join(codexHome, "generated_images");
const generatedImage = async (requested: string) => {
  if (!path.isAbsolute(requested)) throw new Error("Expected an absolute image path");
  const [rootPath, targetPath] = await Promise.all([
    fs.realpath(generatedImagesRoot),
    fs.realpath(requested),
  ]);
  const relative = path.relative(rootPath, targetPath);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative))
    throw new Error("Image is outside the generated images directory");
  const stat = await fs.stat(targetPath);
  if (!stat.isFile()) throw new Error("Not a file");
  return {
    path: targetPath,
    size: stat.size,
    name: path.basename(targetPath),
    mime: mime[path.extname(targetPath).toLowerCase()] || "application/octet-stream",
  };
};
const expectedAuthorization = config.auth
  ? `Basic ${Buffer.from(`${config.auth.username}:${config.auth.password}`, "utf8").toString("base64")}`
  : null;
const authorized = (req: http.IncomingMessage) => {
  if (!expectedAuthorization) return true;
  const received = Buffer.from(req.headers.authorization || "", "utf8");
  const expected = Buffer.from(expectedAuthorization, "utf8");
  return received.length === expected.length && crypto.timingSafeEqual(received, expected);
};
const requireAuthorization = (res: http.ServerResponse) => {
  res.writeHead(401, {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-store",
    "WWW-Authenticate": 'Basic realm="Codex Web", charset="UTF-8"',
  });
  res.end("Authentication required");
};
const sendJson = (res: http.ServerResponse, status: number, body: any) => {
  const data = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": data.length,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(data);
};
async function runWorkbenchRead(
  operation: string,
  params: URLSearchParams,
  res: http.ServerResponse,
) {
  if (operation !== "coastal.stations" && operation !== "coastal.readings")
    return sendJson(res, 404, { error: "No provider for this workbench read" });
  const network = params.get("network");
  if (network !== "tide" && network !== "buoy")
    return sendJson(res, 400, { error: "Invalid network" });
  try {
    if (operation === "coastal.stations") return sendJson(res, 200, await coastalCatalog(network));
    const station = params.get("station") || "";
    const hours = Number(params.get("hours") || 24);
    const product = params.get("product") || "main";
    if (
      !validStation(network, station) ||
      !coastalRanges.some((range) => range === hours) ||
      (product !== "main" && (product !== "weather" || network !== "tide"))
    ) {
      return sendJson(res, 400, { error: "Invalid station, range, or product" });
    }
    return sendJson(
      res,
      200,
      await coastalReadings(network, station, hours, product, params.get("refresh") === "1"),
    );
  } catch {
    return sendJson(res, 503, { error: "NOAA data temporarily unavailable" });
  }
}
const readJson = async (req: http.IncomingMessage, limit = config.maxActionBodyBytes) => {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += data.length;
    if (size > limit) return undefined;
    chunks.push(data);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
};
const rejectLargeAction = (res: http.ServerResponse) => {
  res.setHeader("Connection", "close");
  return sendJson(res, 413, {
    error: `Request body exceeds ${uploadSizeLabel(config.maxActionBodyBytes)}. Upload large files from the Files panel.`,
  });
};

let largeActions = 0;
let actionCount = 0;
let fileUploads = 0;
const eventStreams = new Set<http.ServerResponse>();
const server = http.createServer(async (req, res) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "same-origin");
  let url: URL;
  try {
    url = new URL(req.url || "/", "http://localhost");
  } catch {
    res.writeHead(400);
    return res.end("Invalid URL");
  }
  const prefix = config.basePath === "/" ? "" : config.basePath;
  if (prefix && url.pathname === prefix) {
    res.writeHead(308, { Location: `${prefix}/${url.search}` });
    return res.end();
  }
  if (prefix && !url.pathname.startsWith(`${prefix}/`)) {
    res.writeHead(404);
    return res.end("Not found");
  }
  const localPath = url.pathname.slice(prefix.length) || "/";
  if (localPath.startsWith("/workbench-frame/")) {
    await serveWorkbenchAsset(localPath, req.method, res);
    return;
  }
  if (!authorized(req)) return requireAuthorization(res);
  if (localPath.startsWith("/api/workbench/blender")) {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    try {
      if (localPath === "/api/workbench/blender/download" && req.method === "GET") {
        const download = await blender.download(url.searchParams.get("token"));
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Length": download.size,
          "Content-Disposition": 'attachment; filename="project.blend"',
        });
        const stream = createReadStream(download.path);
        res.once("close", () => stream.destroy());
        stream.on("error", () => res.destroy()).pipe(res);
        return;
      }
      if (req.method !== "POST") return sendJson(res, 404, { error: "Not found" });
      const upload = localPath === "/api/workbench/blender/upload";
      const invalid = writeRequestError(req, upload ? "application/octet-stream" : "application/json");
      if (invalid) return sendJson(res, invalid.status, { error: invalid.error });
      if (upload)
        return sendJson(res, 200, await blender.upload(
          url.searchParams.get("token"), req, config.maxFileUploadBytes, url.searchParams.get("revision")));
      if (localPath !== "/api/workbench/blender") return sendJson(res, 404, { error: "Not found" });
      const message = await readJson(req, 48_000);
      if (message?.operation === "start") {
        const { manifest } = await readWorkbenchBundle(config.workbenchDirectory, message.key || "");
        if (!manifest.permissions.includes("runtime:blender"))
          return sendJson(res, 403, { error: "此工作台没有 Blender 运行权限。" });
        return sendJson(res, 200, await blender.open(message.token));
      }
      if (message?.operation === "save")
        return sendJson(res, 200, await blender.save(message.token, message.arguments?.expectedRevision));
      if (typeof message?.operation !== "string") throw new Error("Invalid Blender request");
      const args = message.arguments ?? {};
      if (typeof args !== "object" || Array.isArray(args)) throw new Error("Invalid Blender parameters");
      return sendJson(res, 200, await blender.call(message.token, message.operation, args));
    } catch (error) {
      if (error instanceof BlenderOperationError && !res.destroyed)
        return sendJson(res, 200, { error: error.message });
      if (!res.headersSent && !res.destroyed)
        return sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
      return;
    }
  }
  if (localPath === "/api/workbench/plugins" && req.method === "GET") {
    try {
      return sendJson(res, 200, await readWorkbenchCatalog(config.workbenchDirectory));
    } catch {
      return sendJson(res, 503, { error: "The workbench registry could not be read." });
    }
  }
  if (localPath === "/api/workbench/tools" && req.method === "POST") {
    const invalid = writeRequestError(req, "application/json");
    if (invalid) return sendJson(res, invalid.status, { error: invalid.error });
    if (Number(req.headers["content-length"]) > 64_000)
      return sendJson(res, 413, { error: "Tool message is too large" });
    const abort = new AbortController();
    res.once("close", () => abort.abort());
    const tools = controller.workbenchTools;
    try {
      const message = await readJson(req, 64_000);
      res.setHeader("Cache-Control", "no-store");
      switch (message?.type) {
        case "bind":
          return sendJson(res, 200, { token: await tools.bind(message.key) });
        case "poll": {
          const result = await tools.poll(message.token, message.after, abort.signal);
          if (!abort.signal.aborted) return sendJson(res, 200, result);
          return;
        }
        case "reply":
          tools.reply(message.token, message.id, message.reply);
          return sendJson(res, 200, {});
        case "close":
          tools.close(message.token);
          return sendJson(res, 200, {});
      }
      return sendJson(res, 400, { error: "Invalid workbench tool message" });
    } catch (error) {
      if (!abort.signal.aborted)
        return sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
      return;
    }
  }
  if (req.method === "POST" && localPath === "/api/workbench/frame") {
    const invalid = writeRequestError(req, "application/json");
    if (invalid) return sendJson(res, invalid.status, { error: invalid.error });
    try {
      const key = url.searchParams.get("key") || "";
      return sendJson(res, 200, {
        url: prefix + (await openWorkbenchBundle(config.workbenchDirectory, key)),
      });
    } catch {
      return sendJson(res, 404, { error: "Workbench package is unavailable" });
    }
  }
  const bundleRead = /^\/api\/workbench\/package-data\/([^/]+)\/([a-z0-9.-]+)$/.exec(localPath);
  if (bundleRead && req.method === "GET") {
    try {
      const [, key, read] = bundleRead;
      const { manifest } = await readWorkbenchBundle(
        config.workbenchDirectory,
        decodeURIComponent(key),
      );
      if (!manifest.reads?.includes(read))
        return sendJson(res, 403, { error: "Read was not declared by this package" });
      return await runWorkbenchRead(read, url.searchParams, res);
    } catch {
      return sendJson(res, 404, { error: "Workbench package is unavailable" });
    }
  }
  if (req.method === "GET") {
    if (localPath === "/api/workbench/coastal/stations")
      return runWorkbenchRead("coastal.stations", url.searchParams, res);
    if (localPath === "/api/workbench/coastal/readings")
      return runWorkbenchRead("coastal.readings", url.searchParams, res);
  }
  if (localPath === "/api/bootstrap" && req.method === "GET") {
    try {
      return sendJson(res, 200, await controller.bootstrap());
    } catch (error) {
      return sendJson(res, 503, {
        ready: false,
        stage: "error",
        runtime: controller.runtime(),
        error: error instanceof Error ? error.message : String(error),
        meta: { ...meta(), codexStatus: codex.status },
      });
    }
  }
  if (localPath === "/api/events/stream" && req.method === "GET") {
    eventStreams.add(res);
    res.once("close", () => eventStreams.delete(res));
    return streamEvents(req, res, events, url);
  }
  if (localPath === "/api/events" && req.method === "GET")
    return sendJson(
      res,
      200,
      events.read(
        Number(url.searchParams.get("cursor") || 0),
        url.searchParams.get("instance") || undefined,
      ),
    );
  if (localPath === "/api/runtime" && req.method === "GET")
    return sendJson(res, 200, controller.runtime());
  if (localPath === "/api/actions" && req.method === "POST") {
    const invalid = writeRequestError(req, "application/json");
    if (invalid) return sendJson(res, invalid.status, { error: invalid.error });
    const length = Number(req.headers["content-length"]);
    if (length > config.maxActionBodyBytes) return rejectLargeAction(res);
    const large = !Number.isFinite(length) || length > 512 * 1024;
    if (actionCount >= 16 || (large && largeActions >= 1)) {
      res.setHeader("Retry-After", "2");
      return sendJson(res, 429, { error: "Server is busy handling uploads; retry shortly" });
    }
    actionCount++;
    if (large) largeActions++;
    try {
      const message = await readJson(req);
      if (message === undefined) return rejectLargeAction(res);
      return sendJson(res, 200, { messages: await controller.handle(message) });
    } catch (error) {
      return sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
    } finally {
      actionCount--;
      if (large) largeActions--;
    }
  }
  if (localPath === "/api/files/upload" && req.method === "POST") {
    const reject = (status: number, error: string) => {
      if (res.destroyed) return;
      if (!req.complete) res.setHeader("Connection", "close");
      sendJson(res, status, { error });
    };
    const invalid = writeRequestError(req, "application/octet-stream");
    if (invalid) return reject(invalid.status, invalid.error);
    if (Number(req.headers["content-length"]) > config.maxFileUploadBytes)
      return reject(413, new UploadTooLargeError(config.maxFileUploadBytes).message);
    if (fileUploads >= 2) {
      res.setHeader("Retry-After", "2");
      return reject(429, "File service is busy; retry shortly");
    }
    const header = req.headers["x-codex-upload"];
    if (typeof header !== "string") return reject(400, "Missing upload information");
    const fields = new URLSearchParams(header);
    fileUploads++;
    try {
      const files = await controller.filesFor({
        scope: fields.get("scope") || undefined,
        threadId: fields.get("threadId") || undefined,
        workspaceToken: fields.get("workspaceToken") || undefined,
      });
      const file = await files.uploadStream(
        fields.get("directory") || "",
        fields.get("name") || "",
        req.iterator({ destroyOnReturn: false }),
      );
      if (!res.destroyed) sendJson(res, 200, { file });
    } catch (error) {
      reject(
        error instanceof UploadTooLargeError ? 413 : 400,
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      fileUploads--;
    }
    return;
  }
  const attachmentMatch = localPath.match(/^\/attachments\/([^/]+)\/([^/]+)\/([^/]+)$/);
  if (attachmentMatch) {
    let parts: string[];
    try {
      parts = attachmentMatch.slice(1).map((part) => decodeURIComponent(part));
    } catch {
      res.writeHead(404);
      return res.end("Not found");
    }
    let download;
    try {
      download = await attachmentStore.resolveDownload(parts[0], parts[1], parts[2]);
    } catch {
      download = null;
    }
    if (!download) {
      res.writeHead(404, {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
      });
      return res.end("Not found");
    }
    res.writeHead(200, fileHeaders(download, url.searchParams.get("inline") === "1"));
    createReadStream(download.path)
      .on("error", () => {
        if (!res.headersSent) res.writeHead(404);
        res.end();
      })
      .pipe(res);
    return;
  }
  if (
    (localPath === "/api/files/raw" || localPath === "/api/files/download") &&
    req.method === "GET"
  ) {
    const relative = url.searchParams.get("path") || "";
    try {
      const download = await controller.downloadFor({
        path: relative,
        scope: url.searchParams.get("scope") || undefined,
        threadId: url.searchParams.get("threadId") || undefined,
        workspaceToken: url.searchParams.get("workspaceToken") || undefined,
      });
      res.writeHead(200, fileHeaders(download, localPath.endsWith("/raw")));
      createReadStream(download.path)
        .on("error", () => res.end())
        .pipe(res);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const local = url.searchParams.get("scope") === "local";
      const denied = code === "EACCES" || code === "EPERM";
      res.writeHead(denied ? 403 : 404, {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(
        local
          ? denied
            ? "The service account cannot read this file."
            : code === "ENOENT" || code === "ENOTDIR"
              ? "File not found on the machine running Codex Web UI."
              : error instanceof Error
                ? error.message
                : "Local file unavailable."
          : "Not found",
      );
    }
    return;
  }
  if (localPath === "/api/generated-images/raw" && req.method === "GET") {
    try {
      const image = await generatedImage(url.searchParams.get("path") || "");
      res.writeHead(200, fileHeaders(image, true));
      createReadStream(image.path)
        .on("error", () => res.end())
        .pipe(res);
    } catch {
      res.writeHead(404, {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end("Not found");
    }
    return;
  }
  if (vite) {
    req.url = `${localPath}${url.search}`;
    return vite.middlewares(req, res, () => {
      res.writeHead(404);
      res.end();
    });
  }
  try {
    const relative = localPath === "/" ? "index.html" : localPath.replace(/^\//, "");
    const target = path.resolve(root, "dist", relative);
    if (!target.startsWith(path.resolve(root, "dist") + path.sep))
      throw new Error("Invalid asset path");
    let asset = target;
    let encoding = "";
    for (const candidate of acceptedEncodings(req.headers["accept-encoding"])) {
      const compressed = `${target}.${candidate === "gzip" ? "gz" : "br"}`;
      try {
        if ((await fs.stat(compressed)).isFile()) {
          asset = compressed;
          encoding = candidate;
          break;
        }
      } catch {
        /* Older builds may not have compressed assets. */
      }
    }
    const stat = await fs.stat(asset);
    if (!stat.isFile()) throw new Error("Not a file");
    res.setHeader("Vary", "Accept-Encoding");
    if (encoding) res.setHeader("Content-Encoding", encoding);
    res.writeHead(200, {
      "Content-Type": mime[path.extname(target)] || "application/octet-stream",
      "Cache-Control":
        relative === "index.html"
          ? "no-store, no-cache, must-revalidate"
          : "public, max-age=31536000, immutable",
      "Content-Length": stat.size,
    });
    const stream = createReadStream(asset);
    res.on("close", () => stream.destroy());
    stream.on("error", () => res.destroy()).pipe(res);
  } catch {
    if (localPath.startsWith("/assets/")) {
      console.warn(`404 asset request (stale cached index.html?): ${localPath}`);
    }
    res.writeHead(404, {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end("Not found");
  }
});
blender.attach(server);
server.listen(config.port, config.host, async () => {
  console.log(`Codex Web: http://${config.host}:${config.port}${route()}`);
  console.log(`Workspace: ${workspaceFs.path}`);
  console.log(`HTTP Basic Auth: ${config.auth ? "enabled" : "disabled"}`);
  try {
    await controller.start();
  } catch (error) {
    console.error("Codex app-server failed:", error);
  }
});
server.requestTimeout = 120_000;
server.headersTimeout = 15_000;
let shuttingDown = false;
const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const stream of eventStreams) stream.end();
  server.close();
  await blender.stop();
  await controller.handle({ type: "runtime.stop" });
  await vite?.close();
};
process.on("SIGTERM", () => {
  void shutdown();
});
process.on("SIGINT", () => {
  void shutdown();
});
