import { accessSync, constants, realpathSync, statSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { IncomingMessage } from "node:http";

type OpinionValidity =
  | "valid"
  | "superseded"
  | "invalidated"
  | "pending_review"
  | "withheld_access";

type ScopedReuseChoice = {
  findingId?: string;
  side: "candidate" | "original";
  action: "trial" | "use" | "avoid";
  condition?: string;
  validity?: OpinionValidity;
};

type ScopedReplacementChoice = {
  findingId?: string;
  action: "replace" | "retain" | "split";
  condition?: string;
  reviewedPairs?: number;
  validity?: OpinionValidity;
};

type Evaluation = {
  historical?: "changed" | "unknown";
  version: number;
  reuse: "trial" | "use" | "avoid" | "multiple" | "undecided";
  replacement: "replace" | "retain" | "split" | "multiple" | "undecided";
  reuseChoices?: ScopedReuseChoice[];
  replacementChoices?: ScopedReplacementChoice[];
  passed: number;
  failed: number;
  unverified: number;
  missing: number;
  ready: number;
  reviewed: number;
  hold: number;
  open: number;
  repeats: number;
  original: number;
  originalReuse?: "trial" | "use" | "avoid" | "multiple";
  repeatFailed?: number;
  repeatUnverified?: number;
  repeatMissing?: number;
  originalFailed?: number;
  originalUnverified?: number;
  originalMissing?: number;
  reviewedPairs?: number;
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

const VALID_VALIDITIES = new Set<OpinionValidity>([
  "valid",
  "superseded",
  "invalidated",
  "pending_review",
  "withheld_access",
]);

// Older summaries have totals only. Check any supplied breakdown against
// its own total without adding potentially overflowing counts.
function within(total: number, ...counts: (number | undefined)[]) {
  for (const count of counts) {
    if (count === undefined) continue;
    if (!Number.isSafeInteger(count) || count < 0 || count > total) return false;
    total -= count;
  }
  return true;
}

function publicReuseChoices(value: unknown): ScopedReuseChoice[] | undefined {
  if (value === undefined) return;
  if (!Array.isArray(value)) throw new Error("Invalid HG_WORKBENCH_DELIVERY evaluation");
  return value.map((item) => {
    if (
      !item ||
      typeof item !== "object" ||
      Array.isArray(item) ||
      (item.side !== "candidate" && item.side !== "original") ||
      !["trial", "use", "avoid"].includes(item.action) ||
      (item.condition !== undefined && typeof item.condition !== "string") ||
      (item.findingId !== undefined && typeof item.findingId !== "string") ||
      (item.validity !== undefined && !VALID_VALIDITIES.has(item.validity))
    )
      throw new Error("Invalid HG_WORKBENCH_DELIVERY evaluation");
    const condition = item.condition?.trim();
    const findingId = item.findingId?.trim();
    return {
      ...(findingId && { findingId }),
      side: item.side,
      action: item.action,
      ...(condition && { condition }),
      ...(item.validity !== undefined && { validity: item.validity }),
    };
  });
}

function publicReplacementChoices(value: unknown): ScopedReplacementChoice[] | undefined {
  if (value === undefined) return;
  if (!Array.isArray(value)) throw new Error("Invalid HG_WORKBENCH_DELIVERY evaluation");
  return value.map((item) => {
    if (
      !item ||
      typeof item !== "object" ||
      Array.isArray(item) ||
      !["replace", "retain", "split"].includes(item.action) ||
      (item.condition !== undefined && typeof item.condition !== "string") ||
      (item.findingId !== undefined && typeof item.findingId !== "string") ||
      (item.reviewedPairs !== undefined &&
        (!Number.isSafeInteger(item.reviewedPairs) || item.reviewedPairs < 1)) ||
      (item.validity !== undefined && !VALID_VALIDITIES.has(item.validity))
    )
      throw new Error("Invalid HG_WORKBENCH_DELIVERY evaluation");
    const condition = item.condition?.trim();
    const findingId = item.findingId?.trim();
    return {
      ...(findingId && { findingId }),
      action: item.action,
      ...(condition && { condition }),
      ...(item.reviewedPairs !== undefined && { reviewedPairs: item.reviewedPairs }),
      ...(item.validity !== undefined && { validity: item.validity }),
    };
  });
}

// Never expose free-form review notes, case identifiers or supporting evidence.
function publicEvaluation(value: Evaluation | undefined): Evaluation | undefined {
  if (value === undefined) return;
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid HG_WORKBENCH_DELIVERY evaluation");
  const {
    historical,
    version,
    reuse,
    replacement,
    reuseChoices: rawReuseChoices,
    replacementChoices: rawReplacementChoices,
    passed,
    failed,
    unverified,
    missing,
    ready,
    reviewed,
    hold,
    open,
    repeats,
    original,
    originalReuse,
    repeatFailed,
    repeatUnverified,
    repeatMissing,
    originalFailed,
    originalUnverified,
    originalMissing,
    reviewedPairs,
  } = value;
  const reuseChoices = publicReuseChoices(rawReuseChoices);
  const replacementChoices = publicReplacementChoices(rawReplacementChoices);
  if (
    !Number.isSafeInteger(version) ||
    version < 1 ||
    !["trial", "use", "avoid", "multiple", "undecided"].includes(reuse) ||
    (originalReuse !== undefined &&
      !["trial", "use", "avoid", "multiple"].includes(originalReuse)) ||
    !["replace", "retain", "split", "multiple", "undecided"].includes(replacement) ||
    [passed, failed, unverified, missing, ready, reviewed, hold, open, repeats, original].some(
      (count) => !Number.isSafeInteger(count) || count < 0,
    ) ||
    !within(repeats, repeatFailed, repeatUnverified, repeatMissing) ||
    !within(original, originalFailed, originalUnverified, originalMissing) ||
    ready > passed ||
    reviewed > unverified ||
    BigInt(ready) + BigInt(reviewed) + BigInt(hold) + BigInt(open) !==
      BigInt(passed) + BigInt(failed) + BigInt(unverified) + BigInt(missing) ||
    (reviewedPairs !== undefined &&
      (!Number.isSafeInteger(reviewedPairs) || reviewedPairs < 1 || replacement === "undecided"))
  )
    throw new Error("Invalid HG_WORKBENCH_DELIVERY evaluation");
  return {
    ...(historical === "changed" || historical === "unknown" ? { historical } : {}),
    version,
    reuse,
    replacement,
    ...(reuseChoices?.length ? { reuseChoices } : {}),
    ...(replacementChoices?.length ? { replacementChoices } : {}),
    passed,
    failed,
    unverified,
    missing,
    ready,
    reviewed,
    hold,
    open,
    repeats,
    original,
    ...(originalReuse !== undefined && { originalReuse }),
    ...(repeatFailed !== undefined && { repeatFailed }),
    ...(repeatUnverified !== undefined && { repeatUnverified }),
    ...(repeatMissing !== undefined && { repeatMissing }),
    ...(originalFailed !== undefined && { originalFailed }),
    ...(originalUnverified !== undefined && { originalUnverified }),
    ...(originalMissing !== undefined && { originalMissing }),
    ...(reviewedPairs !== undefined && { reviewedPairs }),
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
