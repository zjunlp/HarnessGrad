import { accessSync, constants, realpathSync, statSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { IncomingMessage } from "node:http";

type Evaluation = {
  historical?: "changed" | "unknown";
  version: number;
  passed: number;
  failed: number;
  unverified: number;
  missing: number;
  repeats: number;
  original: number;
  repeatFailed?: number;
  repeatUnverified?: number;
  repeatMissing?: number;
  originalFailed?: number;
  originalUnverified?: number;
  originalMissing?: number;
  excluded?: number;
};

export type Delivery = {
  sidebar?: string;
  runRef?: string;
  sha256: string;
  harnessVersion: string;
  components: string[];
  model: string;
  evaluation?: Evaluation;
};

function within(total: number, ...counts: (number | undefined)[]) {
  for (const count of counts) {
    if (count === undefined) continue;
    if (!Number.isSafeInteger(count) || count < 0 || count > total) return false;
    total -= count;
  }
  return true;
}

// Only allow named aggregate measurements across the workspace boundary.
function publicEvaluation(value: Evaluation | undefined): Evaluation | undefined {
  if (value === undefined) return;
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid HG_WORKBENCH_DELIVERY evaluation");
  const {
    version,
    passed,
    failed,
    unverified,
    missing,
    repeats,
    original,
    historical,
    excluded,
    repeatFailed,
    repeatUnverified,
    repeatMissing,
    originalFailed,
    originalUnverified,
    originalMissing,
  } = value;
  if (
    !Number.isSafeInteger(version) ||
    version < 1 ||
    (historical !== undefined && historical !== "changed" && historical !== "unknown") ||
    [passed, failed, unverified, missing, repeats, original].some(
      (n) => !Number.isSafeInteger(n) || n < 0,
    ) ||
    !within(Number.MAX_SAFE_INTEGER, passed, failed, unverified, missing) ||
    !within(Number.MAX_SAFE_INTEGER, excluded) ||
    !within(repeats, repeatFailed, repeatUnverified, repeatMissing) ||
    !within(original, originalFailed, originalUnverified, originalMissing)
  )
    throw new Error("Invalid HG_WORKBENCH_DELIVERY evaluation");
  return {
    version,
    passed,
    failed,
    unverified,
    missing,
    repeats,
    original,
    ...(historical && { historical }),
    ...(excluded !== undefined && { excluded }),
    ...(repeatFailed !== undefined && { repeatFailed }),
    ...(repeatUnverified !== undefined && { repeatUnverified }),
    ...(repeatMissing !== undefined && { repeatMissing }),
    ...(originalFailed !== undefined && { originalFailed }),
    ...(originalUnverified !== undefined && { originalUnverified }),
    ...(originalMissing !== undefined && { originalMissing }),
  };
}

function directory(name: string) {
  const value = process.env[name];
  if (
    !value ||
    !path.isAbsolute(value) ||
    value === path.parse(value).root ||
    realpathSync.native(value) !== value ||
    !statSync(value).isDirectory()
  )
    throw new Error(`A real, absolute ${name} directory is required for a delivery`);
  return value;
}

// The launcher validates and installs the artifact. Only these public fields go to the browser.
export function deliveryConfig() {
  const raw = process.env.HG_WORKBENCH_DELIVERY;
  if (raw === undefined) return;
  let parsed: Delivery;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("Invalid HG_WORKBENCH_DELIVERY");
  }
  if (
    typeof parsed?.sha256 !== "string" ||
    (parsed.runRef !== undefined &&
      (typeof parsed.runRef !== "string" || !/^[a-f0-9]{7}$/i.test(parsed.runRef))) ||
    !/^[a-f0-9]{64}$/.test(parsed.sha256) ||
    typeof parsed.harnessVersion !== "string" ||
    !parsed.harnessVersion.trim() ||
    typeof parsed.model !== "string" ||
    !parsed.model.trim() ||
    !Array.isArray(parsed.components) ||
    !parsed.components.every((name) => typeof name === "string" && name.trim())
  )
    throw new Error("Invalid HG_WORKBENCH_DELIVERY");
  const { sha256, harnessVersion, components, model, runRef } = parsed;
  const evaluation = publicEvaluation(parsed.evaluation);
  const workspace = directory("CODEX_WEB_DEFAULT_WORKSPACE");
  const home = directory("CODEX_HOME");
  if (
    workspace === home ||
    workspace.startsWith(home + path.sep) ||
    home.startsWith(workspace + path.sep)
  )
    throw new Error("The project and isolated Codex home must be separate directories");
  const executable = process.env.HG_WORKBENCH_CODEX_BIN;
  if (!executable || !path.isAbsolute(executable))
    throw new Error("An absolute HG_WORKBENCH_CODEX_BIN is required");
  const bin = realpathSync.native(executable);
  if (!statSync(bin).isFile() || bin.startsWith(workspace + path.sep))
    throw new Error("Expected an executable outside the project");
  accessSync(bin, constants.X_OK);
  if (
    process.argv.includes("--dev") ||
    (process.env.CODEX_WEB_HOST || "127.0.0.1") !== "127.0.0.1" ||
    !/^\/[a-zA-Z0-9_-]{24,128}\/?$/.test(process.env.CODEX_WEB_BASE_PATH || "")
  )
    throw new Error("Delivery requires loopback, a private base path and a production build");
  return {
    delivery: {
      ...(parsed.sidebar && { sidebar: parsed.sidebar }),
      sha256,
      harnessVersion,
      components,
      model,
      ...(runRef && { runRef }),
      ...(evaluation && { evaluation }),
    },
    bin,
  };
}

export function allowDeliveryRequest(req: IncomingMessage, prefix: string) {
  const host = `127.0.0.1:${req.socket.localPort}`;
  const origin = req.headers.origin;
  const site = req.headers["sec-fetch-site"];
  if (
    req.headers.host !== host ||
    (origin !== undefined && origin !== `http://${host}`) ||
    (req.method !== "GET" && req.method !== "POST") ||
    (req.method === "POST" && !origin)
  )
    return false;
  // The launcher opens the UI in a new tab from a different loopback port.
  if (site && site !== "same-origin" && site !== "none")
    return (
      req.method === "GET" &&
      !origin &&
      req.url === prefix + "/" &&
      req.headers["sec-fetch-mode"] === "navigate" &&
      req.headers["sec-fetch-dest"] === "document"
    );
  return true;
}

// Allow the early theme script in index.html, and keep all network requests on this origin.
export const deliveryCsp = [
  "default-src 'self'",
  "script-src 'self' 'sha256-Ty6kKYvRdzZ4aCvajugnzOeNwLn8uxebgUkcI7AnfUw='",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' data: blob:",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join("; ");

// A tool can move a directory between a file panel request and the read itself.
// In the Linux delivery runtime, validate the actual open file and keep its handle
// for the read or stream. A second path lookup could follow a replacement link.
export async function openDeliveryFile(file: string) {
  const handle = await fs.open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await handle.stat();
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      (await fs.readlink(`/proc/self/fd/${handle.fd}`)) !== file
    )
      throw new Error("Delivery file changed");
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export async function readDeliveryFile(file: string) {
  const handle = await openDeliveryFile(file);
  try {
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}
