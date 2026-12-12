import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { installWorkbench, readWorkbenchBundle } from "../../../server/workbench/catalog.ts";
import { openWorkbenchBundle, serveWorkbenchAsset } from "../../../server/workbench/packages.ts";
import type { AppWorkbench } from "../../../server/workbench/manifest.ts";

export type QaCheckOptions = {
  outDir?: string;
  strict?: boolean;
  browserPath?: string;
};

type LayoutMetrics = {
  viewport: { width: number; height: number };
  theme: "light" | "dark";
  appliedTheme: string;
  bgLuminance: number | null;
  scrollWidth: number;
  clientWidth: number;
  scrollHeight: number;
  clientHeight: number;
  horizontalOverflowPx: number;
  rootTextLength: number;
  emptyRoot: boolean;
  initialAlerts: string[];
  hasAboveFoldVisual: boolean;
  visualCount: number;
  interactiveCount: number;
  clippedControls: Array<{ label: string; right: number; viewportWidth: number }>;
  tinyControls: Array<{ label: string; width: number; height: number }>;
  svgTextOverlaps: Array<{ a: string; b: string }>;
  svgTextClipped?: string[];
  jargonLeaks: string[];
};

type ClickOutcome = {
  label: string;
  tag: string;
  domChanged: boolean;
  draftAdded: boolean;
  newAlerts: string[];
};

type ToolProbe = {
  tool: string;
  ok: boolean;
  error?: string;
  preview?: string;
};

export type WorkbenchQaReport = {
  schema: "codex-workbench.qa-report.v1";
  status: "pass" | "warn" | "fail";
  packageKey: string;
  packageDir: string;
  outDir: string;
  browser: string;
  handshake: {
    ready: boolean;
    toolsReady: boolean;
    declaredTools: number;
    declaredReadTools: number;
  };
  runtimeErrors: {
    pageErrors: string[];
    consoleErrors: string[];
    networkErrors: string[];
  };
  views: {
    narrowLight: LayoutMetrics;
    narrowDark: LayoutMetrics;
    wideLight: LayoutMetrics;
  };
  interactions: {
    clicksAttempted: number;
    clicksWithVisualChange: number;
    draftsCaptured: Array<{ text: string; length: number }>;
    outcomes: ClickOutcome[];
  };
  readToolProbes: ToolProbe[];
  screenshots: {
    narrowLight: string;
    narrowDark: string;
    wideLight: string;
    scrolledLight: string;
    afterClicks: string;
    tabs: Array<{ index: number; label: string; path: string }>;
  };
  tabs: Array<{
    index: number;
    label: string;
    metrics: LayoutMetrics;
    warnings: string[];
  }>;
  hardFailures: string[];
  warnings: string[];
};

async function isExecutableFile(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}

export async function findBrowserBinary(explicitPath?: string): Promise<string> {
  const envCandidates = [
    explicitPath,
    process.env.CODEX_WORKBENCH_BROWSER,
    process.env.CHROME_BIN,
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  ].filter((value): value is string => Boolean(value && value.trim()));

  for (const candidate of envCandidates) {
    if (await isExecutableFile(candidate)) return candidate;
  }

  const msPlaywright = path.join(os.homedir(), ".cache", "ms-playwright");
  try {
    const entries = (await fs.readdir(msPlaywright)).sort().reverse();
    const preferred: string[] = [];
    const fallback: string[] = [];
    for (const entry of entries) {
      if (entry.startsWith("chromium_headless_shell-")) {
        preferred.push(
          path.join(msPlaywright, entry, "chrome-headless-shell-linux64", "chrome-headless-shell"),
          path.join(msPlaywright, entry, "chrome-linux", "headless_shell"),
        );
      } else if (entry.startsWith("chromium-")) {
        fallback.push(
          path.join(msPlaywright, entry, "chrome-linux64", "chrome"),
          path.join(msPlaywright, entry, "chrome-linux", "chrome"),
        );
      }
    }
    for (const candidate of [...preferred, ...fallback]) {
      if (await isExecutableFile(candidate)) return candidate;
    }
  } catch {
    // Cache directory absent; continue searching PATH.
  }

  const pathDirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const name of ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable"]) {
    for (const dir of pathDirs) {
      const candidate = path.join(dir, name);
      if (await isExecutableFile(candidate)) return candidate;
    }
  }

  throw new Error(
    "No headless Chromium/Chrome binary found. Set CODEX_WORKBENCH_BROWSER or CHROME_BIN to a local Chromium executable.",
  );
}

class CdpClient {
  private ws: WebSocket;
  private nextId = 0;
  private pending = new Map<
    number,
    { resolve: (value: any) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
  >();
  private listeners = new Map<string, Set<(params: any, sessionId?: string) => void>>();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on("message", (raw) => {
      let msg: any;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (typeof msg.id === "number") {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        clearTimeout(entry.timer);
        this.pending.delete(msg.id);
        if (msg.error) {
          entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        } else {
          entry.resolve(msg.result);
        }
        return;
      }
      if (typeof msg.method === "string") {
        const set = this.listeners.get(msg.method);
        if (set) {
          for (const handler of set) handler(msg.params, msg.sessionId);
        }
      }
    });
    ws.on("close", () => {
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error("CDP WebSocket closed"));
      }
      this.pending.clear();
    });
  }

  static async connect(wsUrl: string): Promise<CdpClient> {
    const ws = new WebSocket(wsUrl, { perMessageDeflate: false });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out connecting to Chromium CDP")), 10_000);
      ws.once("open", () => {
        clearTimeout(timer);
        resolve();
      });
      ws.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
    return new CdpClient(ws);
  }

  on(method: string, handler: (params: any, sessionId?: string) => void) {
    let set = this.listeners.get(method);
    if (!set) {
      set = new Set();
      this.listeners.set(method, set);
    }
    set.add(handler);
  }

  send(method: string, params: Record<string, unknown> = {}, sessionId?: string, timeoutMs = 15_000) {
    const id = ++this.nextId;
    const payload: Record<string, unknown> = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP call timed out: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify(payload));
    });
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // Ignore close errors.
    }
  }
}

async function launchBrowser(
  binary: string,
  profileDir: string,
): Promise<{ child: ChildProcess; wsUrl: string }> {
  const isHeadlessShell = path.basename(binary).includes("headless");
  const args = [
    ...(isHeadlessShell ? [] : ["--headless=new"]),
    "--no-sandbox",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--disable-extensions",
    "--disable-background-networking",
    "--disable-sync",
    "--metrics-recording-only",
    "--no-first-run",
    "--mute-audio",
    "--remote-debugging-port=0",
    `--user-data-dir=${profileDir}`,
    "about:blank",
  ];
  const child = spawn(binary, args, {
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      XDG_CONFIG_HOME: profileDir,
      XDG_CACHE_HOME: profileDir,
      HOME: profileDir,
    },
  });

  const wsUrl = await new Promise<string>((resolve, reject) => {
    let stderr = "";
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for Chromium DevTools endpoint.\n${stderr.slice(-1200)}`));
    }, 15_000);

    const onData = (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
      const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    };
    child.stderr?.on("data", onData);
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Chromium exited early with code ${code}.\n${stderr.slice(-1200)}`));
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });

  return { child, wsUrl };
}

function buildQaHostHtml(frameUrl: string, nonce: string): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Workbench QA Host</title>
<style>
  html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: #f6f7f9; }
  html[data-theme="dark"], html[data-theme="dark"] body { background: #0f141c; }
  iframe { display: block; width: 100%; height: 100%; border: 0; }
</style>
</head>
<body>
<iframe
  id="wb"
  src="${frameUrl}#${nonce}"
  title="Workbench QA"
  sandbox="allow-scripts allow-downloads allow-popups allow-popups-to-escape-sandbox"
  referrerpolicy="no-referrer"
></iframe>
<script>
(() => {
  const nonce = ${JSON.stringify(nonce)};
  const frame = document.getElementById("wb");
  const state = {
    ready: false,
    toolsReady: false,
    theme: "light",
    drafts: [],
    hostErrors: [],
    readRequests: [],
  };
  let port = null;
  let callSeq = 0;
  const pendingTools = new Map();

  function postContext() {
    if (!port) return;
    document.documentElement.dataset.theme = state.theme;
    port.postMessage({
      kind: "context",
      theme: state.theme,
      draftAvailable: true,
      threadId: "qa-thread",
      results: [],
      artifacts: [],
    });
  }

  window.addEventListener("message", (event) => {
    if (
      state.ready ||
      event.source !== frame.contentWindow ||
      event.origin !== "null" ||
      event.data?.kind !== "workbench:ready" ||
      event.data?.version !== 1 ||
      event.data?.nonce !== nonce
    ) return;
    state.ready = true;
    const channel = new MessageChannel();
    port = channel.port1;
    port.onmessage = ({ data }) => {
      if (!data || typeof data !== "object") return;
      if (data.kind === "tools-ready") {
        state.toolsReady = data.available !== false;
        port.postMessage({ kind: "tool-connection", connected: state.toolsReady });
        return;
      }
      if (data.kind === "tool-result" && typeof data.id === "string") {
        const resolver = pendingTools.get(data.id);
        if (resolver) {
          pendingTools.delete(data.id);
          resolver(data.reply);
        }
        return;
      }
      if (data.kind === "draft" && typeof data.id === "number") {
        if (typeof data.text === "string" && data.text.trim()) {
          state.drafts.push({ text: data.text, at: Date.now() });
          port.postMessage({ kind: "reply", id: data.id, ok: true });
        } else {
          port.postMessage({ kind: "reply", id: data.id, ok: false });
        }
        return;
      }
      if (data.kind === "read" && typeof data.id === "number") {
        state.readRequests.push({ name: data.name, query: data.query });
        port.postMessage({ kind: "reply", id: data.id, ok: false, value: "QA offline host has no live reader" });
        return;
      }
      if (typeof data.id === "number") {
        port.postMessage({ kind: "reply", id: data.id, ok: false });
      }
    };
    frame.contentWindow.postMessage({ kind: "workbench:connect", nonce, version: 1 }, "*", [channel.port2]);
    postContext();
  });

  window.__qaHost = {
    status: () => ({
      ready: state.ready,
      toolsReady: state.toolsReady,
      theme: state.theme,
      draftCount: state.drafts.length,
      drafts: state.drafts.map((d) => ({ text: d.text, length: d.text.length })),
      hostErrors: state.hostErrors,
    }),
    setTheme: (theme) => {
      state.theme = theme === "dark" ? "dark" : "light";
      postContext();
      return state.theme;
    },
    invokeTool: (tool, args = {}) => {
      if (!port) return Promise.resolve({ ok: false, value: "Workbench port not connected" });
      const id = "qa-call-" + (++callSeq);
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          pendingTools.delete(id);
          resolve({ ok: false, value: "Tool call timed out after 6000ms" });
        }, 6000);
        pendingTools.set(id, (reply) => {
          clearTimeout(timer);
          resolve(reply || { ok: false, value: "Empty reply" });
        });
        port.postMessage({
          kind: "tool-call",
          id,
          tool,
          args,
          expiresAt: Date.now() + 8000,
          approvalRequired: false,
        });
      });
    },
  };
})();
</script>
</body>
</html>`;
}

const COLLECT_METRICS_EXPRESSION = `(() => {
  const docEl = document.documentElement;
  const body = document.body;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const root = document.getElementById("workbench") || body;
  const rootText = (root?.innerText || "").trim();

  function parseRgb(color) {
    if (!color) return null;
    const m = color.match(/rgba?\\(\\s*(\\d+)\\s*,\\s*(\\d+)\\s*,\\s*(\\d+)(?:\\s*,\\s*([0-9.]+))?\\s*\\)/i);
    if (!m) return null;
    if (m[4] !== undefined && Number(m[4]) === 0) return null;
    const r = Number(m[1]) / 255;
    const g = Number(m[2]) / 255;
    const b = Number(m[3]) / 255;
    return Number((0.2126 * r + 0.7152 * g + 0.0722 * b).toFixed(3));
  }

  let bgLuminance = null;
  for (const node of [root, body, docEl]) {
    if (!node) continue;
    const lum = parseRgb(getComputedStyle(node).backgroundColor);
    if (lum !== null) {
      bgLuminance = lum;
      break;
    }
  }

  const initialAlerts = Array.from(document.querySelectorAll('[role="alert"], .error, .error-banner'))
    .filter((el) => {
      const style = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && rect.height > 0 && rect.width > 0;
    })
    .map((el) => (el.textContent || "").trim().slice(0, 180))
    .filter(Boolean);

  const visuals = Array.from(document.querySelectorAll('svg, canvas, img, [data-visual], [role="img"]'))
    .filter((el) => {
      const rect = el.getBoundingClientRect();
      return rect.width >= 150 && rect.height >= 80;
    });
  const hasAboveFoldVisual = visuals.some((el) => {
    const rect = el.getBoundingClientRect();
    return rect.top < 560 && rect.bottom > 40;
  });

  const interactiveSelector = 'button, [role="tab"], [role="button"], select, summary, a[href], input:not([type="hidden"])';
  const interactives = Array.from(document.querySelectorAll(interactiveSelector)).filter((el) => {
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  });

  const clippedControls = [];
  const tinyControls = [];
  for (const el of interactives) {
    const rect = el.getBoundingClientRect();
    const label = (el.getAttribute("aria-label") || el.textContent || el.tagName).trim().replace(/\\s+/g, " ").slice(0, 48);
    // Markers inside a pan-able Leaflet map pane can legitimately lie off-canvas in other regions.
    if (rect.right > vw + 3 && !el.closest(".leaflet-pane")) {
      clippedControls.push({ label, right: Math.round(rect.right), viewportWidth: vw });
    }
    if (!(el instanceof SVGElement) && (rect.width < 22 || rect.height < 22) && el.tagName !== "INPUT") {
      tinyControls.push({ label, width: Math.round(rect.width), height: Math.round(rect.height) });
    }
  }

  const svgTextOverlaps = [];
  const svgTextClipped = [];
  for (const svg of document.querySelectorAll("svg")) {
    const svgRect = svg.getBoundingClientRect();
    if (svgRect.width < 120 || svgRect.height < 60) continue;
    const texts = Array.from(svg.querySelectorAll("text"))
      .map((node) => ({
        text: (node.textContent || "").trim().slice(0, 32),
        rect: node.getBoundingClientRect(),
      }))
      .filter((item) => item.text && item.rect.width > 1 && item.rect.height > 1);
    for (const item of texts) {
      if (
        (item.rect.left < svgRect.left - 1 || item.rect.right > svgRect.right + 1) &&
        svgTextClipped.length < 8
      ) {
        svgTextClipped.push(item.text);
      }
    }
    for (let i = 0; i < texts.length && svgTextOverlaps.length < 8; i++) {
      for (let j = i + 1; j < texts.length && svgTextOverlaps.length < 8; j++) {
        const a = texts[i].rect;
        const b = texts[j].rect;
        const ox = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        const oy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        if (ox > 4 && oy > 4) {
          svgTextOverlaps.push({ a: texts[i].text, b: texts[j].text });
        }
      }
    }
  }

  const jargonPatterns = [
    ["NaN", /\\bNaN\\b/],
    ["undefined", /\\bundefined\\b/],
    ["[object Object]", /\\[object Object\\]/],
    ["expectedRevision", /\\bexpectedRevision\\b/],
  ];
  const jargonLeaks = [];
  for (const [name, pattern] of jargonPatterns) {
    if (pattern.test(rootText)) jargonLeaks.push(name);
  }

  const scrollWidth = Math.max(docEl.scrollWidth, body.scrollWidth, root?.scrollWidth || 0);
  const clientWidth = Math.min(docEl.clientWidth || vw, vw);
  return {
    viewport: { width: vw, height: vh },
    appliedTheme: docEl.dataset.theme || "",
    bgLuminance,
    scrollWidth,
    clientWidth,
    scrollHeight: Math.max(docEl.scrollHeight, body.scrollHeight),
    clientHeight: docEl.clientHeight || vh,
    horizontalOverflowPx: Math.max(0, Math.round(scrollWidth - clientWidth)),
    rootTextLength: rootText.length,
    emptyRoot: rootText.length < 20 && visuals.length === 0,
    initialAlerts,
    hasAboveFoldVisual,
    visualCount: visuals.length,
    interactiveCount: interactives.length,
    clippedControls: clippedControls.slice(0, 8),
    tinyControls: tinyControls.slice(0, 8),
    svgTextOverlaps,
    svgTextClipped,
    jargonLeaks,
  };
})()`;

const DISCOVER_CLICKS_EXPRESSION = `(() => {
  const skipPattern = /download|export|导出|下载|清空|清除|reset|delete|删除|移除|upload|上传|导入/i;
  const buckets = { tabOrFilter: [], svgPoint: [], draftAction: [], other: [] };
  const seen = new Set();
  const nodes = Array.from(document.querySelectorAll('button, [role="tab"], summary, svg [data-record], svg [data-index], svg circle[tabindex], svg [role="button"]'));
  for (const el of nodes) {
    if (el.disabled || el.getAttribute("aria-disabled") === "true") continue;
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.pointerEvents === "none") continue;
    const rect = el.getBoundingClientRect();
    if (rect.width < 4 || rect.height < 4) continue;
    const isSvg = el instanceof SVGElement;
    const label = (el.getAttribute("aria-label") || el.textContent || el.dataset?.record || el.tagName).trim().replace(/\\s+/g, " ").slice(0, 64);
    if (!label || skipPattern.test(label) || seen.has(label)) continue;
    seen.add(label);
    const entry = { label, tag: el.tagName.toLowerCase(), isSvg };
    if (isSvg) buckets.svgPoint.push(entry);
    else if (el.hasAttribute("data-qa-draft") || /agent|codex|对话|草稿|发送|分析|复核|评估|研判|修复|问|ask|cite|prompt/i.test(label)) buckets.draftAction.push(entry);
    else if (el.getAttribute("role") === "tab" || el.tagName === "SUMMARY" || /异常|逐行|报告|设置|筛选|fail|suspect|断档|全部|preset|示例|样例|场景|视图|模式/i.test(label)) buckets.tabOrFilter.push(entry);
    else buckets.other.push(entry);
  }
  const picked = [
    ...buckets.draftAction.slice(0, 1),
    ...buckets.svgPoint.slice(0, 1),
    ...buckets.tabOrFilter.slice(0, 3),
    ...buckets.other.slice(0, 1),
  ];
  return picked.slice(0, 6);
})()`;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function runWorkbenchQa(
  packageDir: string,
  options: QaCheckOptions = {},
): Promise<WorkbenchQaReport> {
  const resolvedPkg = path.resolve(packageDir);
  const browser = await findBrowserBinary(options.browserPath);
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codex-workbench-qa-"));
  const registryDir = path.join(tempRoot, "registry");
  const profileDir = path.join(tempRoot, "chrome-profile");
  await fs.mkdir(profileDir, { recursive: true });

  const key = await installWorkbench(resolvedPkg, registryDir, true);
  const bundle = await readWorkbenchBundle(registryDir, key);
  const manifest: AppWorkbench = bundle.manifest;
  const frameUrl = await openWorkbenchBundle(registryDir, key);
  const nonce = randomBytes(16).toString("hex");
  const hostHtml = buildQaHostHtml(frameUrl, nonce);

  const outDir = options.outDir
    ? path.resolve(options.outDir)
    : path.join(os.tmpdir(), `workbench-qa-${manifest.id}-${Date.now()}`);
  await fs.mkdir(outDir, { recursive: true });

  const server = http.createServer((req, res) => {
    const parsed = new URL(req.url || "/", "http://127.0.0.1");
    if (parsed.pathname === "/__qa-host__") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(hostHtml);
      return;
    }
    void serveWorkbenchAsset(parsed.pathname, req.method, res).then((handled) => {
      if (!handled) {
        res.writeHead(404);
        res.end("Not found");
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind QA HTTP server");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  let child: ChildProcess | undefined;
  let cdp: CdpClient | undefined;
  try {
    const launched = await launchBrowser(browser, profileDir);
    child = launched.child;
    cdp = await CdpClient.connect(launched.wsUrl);

    const { targetInfos } = await cdp.send("Target.getTargets");
    let pageTarget = targetInfos.find((item: any) => item.type === "page");
    if (!pageTarget) {
      const created = await cdp.send("Target.createTarget", { url: "about:blank" });
      pageTarget = { targetId: created.targetId };
    }
    const { sessionId: pageSession } = await cdp.send("Target.attachToTarget", {
      targetId: pageTarget.targetId,
      flatten: true,
    });

    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    const networkErrors: string[] = [];
    let iframeSessionId: string | undefined;

    const wireSessionDiagnostics = async (sessionId: string) => {
      await Promise.all([
        cdp!.send("Runtime.enable", {}, sessionId),
        cdp!.send("Log.enable", {}, sessionId).catch(() => {}),
        cdp!.send("Network.enable", {}, sessionId).catch(() => {}),
      ]);
    };

    cdp.on("Target.attachedToTarget", (params) => {
      const info = params.targetInfo;
      if (info?.type === "iframe" || (typeof info?.url === "string" && info.url.includes("/workbench-frame/"))) {
        iframeSessionId = params.sessionId;
        void wireSessionDiagnostics(params.sessionId)
          .then(() => cdp!.send("Runtime.runIfWaitingForDebugger", {}, params.sessionId).catch(() => {}))
          .catch(() => {});
      }
    });
    cdp.on("Runtime.exceptionThrown", (params) => {
      const details = params.exceptionDetails;
      const text =
        details?.exception?.description ||
        details?.text ||
        "Uncaught exception";
      pageErrors.push(String(text).slice(0, 400));
    });
    cdp.on("Runtime.consoleAPICalled", (params) => {
      if (params.type !== "error") return;
      const text = (params.args || [])
        .map((arg: any) => arg.value ?? arg.description ?? "")
        .join(" ")
        .trim();
      if (text) consoleErrors.push(text.slice(0, 400));
    });
    cdp.on("Log.entryAdded", (params) => {
      const entry = params.entry;
      if (entry?.level === "error" && entry?.text) {
        const text = String(entry.text);
        const url = String(entry.url || "");
        // Offline/sandbox QA naturally receives 503 on optional live tile/satellite proxy endpoints.
        if (text.includes("503") && /\/(?:tiles|satellite)\//.test(url)) return;
        consoleErrors.push(text.slice(0, 400));
      }
    });
    const requestUrls = new Map<string, string>();
    cdp.on("Network.requestWillBeSent", (params) => {
      if (params?.requestId && params?.request?.url) {
        requestUrls.set(String(params.requestId), String(params.request.url));
      }
    });
    cdp.on("Network.loadingFailed", (params) => {
      if (params.canceled) return;
      const reqUrl = requestUrls.get(String(params.requestId || "")) || "";
      if (/\/(?:tiles|satellite)\//.test(reqUrl)) return;
      networkErrors.push(`${params.type || "resource"}: ${params.errorText || "failed"}`);
    });

    await Promise.all([
      cdp.send("Page.enable", {}, pageSession),
      wireSessionDiagnostics(pageSession),
      cdp.send(
        "Target.setAutoAttach",
        { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
        pageSession,
      ),
    ]);

    const setViewport = async (width: number, height: number) => {
      await cdp!.send(
        "Emulation.setDeviceMetricsOverride",
        { width, height, deviceScaleFactor: 2, mobile: false },
        pageSession,
      );
    };

    const evalHost = async (expression: string) => {
      const result = await cdp!.send(
        "Runtime.evaluate",
        { expression, awaitPromise: true, returnByValue: true },
        pageSession,
      );
      if (result.exceptionDetails) {
        throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
      }
      return result.result?.value;
    };

    let cachedWorld: { frameId: string; contextId: number } | null = null;
    const evalIframe = async (expression: string) => {
      if (iframeSessionId) {
        const result = await cdp!.send(
          "Runtime.evaluate",
          { expression, awaitPromise: true, returnByValue: true },
          iframeSessionId,
        );
        if (result.exceptionDetails) {
          throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
        }
        return result.result?.value;
      }
      if (!cachedWorld) {
        const tree = await cdp!.send("Page.getFrameTree", {}, pageSession);
        const childFrames = tree.frameTree?.childFrames || [];
        const match = childFrames.find((node: any) =>
          String(node.frame?.url || "").includes("/workbench-frame/"),
        );
        if (!match?.frame?.id) throw new Error("Could not locate sandboxed workbench iframe");
        const world = await cdp!.send(
          "Page.createIsolatedWorld",
          { frameId: match.frame.id, worldName: "codex-workbench-qa" },
          pageSession,
        );
        cachedWorld = { frameId: match.frame.id, contextId: world.executionContextId };
      }
      const result = await cdp!.send(
        "Runtime.evaluate",
        {
          expression,
          contextId: cachedWorld.contextId,
          awaitPromise: true,
          returnByValue: true,
        },
        pageSession,
      );
      if (result.exceptionDetails) {
        throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
      }
      return result.result?.value;
    };

    const screenshot = async (filename: string) => {
      const { data } = await cdp!.send(
        "Page.captureScreenshot",
        { format: "png", fromSurface: true },
        pageSession,
      );
      const target = path.join(outDir, filename);
      await fs.writeFile(target, Buffer.from(data, "base64"));
      return target;
    };

    await setViewport(460, 820);
    await cdp.send("Page.navigate", { url: `${baseUrl}/__qa-host__` }, pageSession);

    const declaredTools = manifest.tools?.length || 0;
    const readTools = (manifest.tools || []).filter((t) => t.access === "read");

    let hostStatus: any = { ready: false, toolsReady: false, drafts: [] };
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      hostStatus = await evalHost("window.__qaHost?.status()").catch(() => hostStatus);
      if (hostStatus?.ready && (declaredTools === 0 || hostStatus?.toolsReady)) break;
      await sleep(120);
    }
    await sleep(450);

    // 1. Narrow Light (460x820 — default right sidebar width)
    const narrowLightRaw = await evalIframe(COLLECT_METRICS_EXPRESSION);
    const narrowLight: LayoutMetrics = { ...narrowLightRaw, theme: "light" };
    const narrowLightPng = await screenshot("01-narrow-light.png");

    // 2. Narrow Dark (460x820)
    await evalHost('window.__qaHost.setTheme("dark")');
    await sleep(300);
    const narrowDarkRaw = await evalIframe(COLLECT_METRICS_EXPRESSION);
    const narrowDark: LayoutMetrics = { ...narrowDarkRaw, theme: "dark" };
    const narrowDarkPng = await screenshot("02-narrow-dark.png");

    // 3. Wide Light (760x820 — expanded right sidebar width)
    await evalHost('window.__qaHost.setTheme("light")');
    await setViewport(760, 820);
    await sleep(300);
    const wideLightRaw = await evalIframe(COLLECT_METRICS_EXPRESSION);
    const wideLight: LayoutMetrics = { ...wideLightRaw, theme: "light" };
    const wideLightPng = await screenshot("03-wide-light.png");

    // 4. Inspect & screenshot EVERY top-level [role="tab"] workspace at 460x820 light
    await setViewport(460, 820);
    await sleep(200);
    const tabLabels: string[] =
      (await evalIframe(`(() => {
        const tabs = Array.from(document.querySelectorAll('[role="tab"]')).filter((el) => {
          const style = getComputedStyle(el);
          const rect = el.getBoundingClientRect();
          return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
        });
        return tabs.map((el) => (el.getAttribute("aria-label") || el.textContent || "").trim().replace(/\\s+/g, " ").slice(0, 48)).filter(Boolean).slice(0, 8);
      })()`)) || [];
    const tabReports: WorkbenchQaReport["tabs"] = [];
    const tabScreenshots: WorkbenchQaReport["screenshots"]["tabs"] = [];
    const initialTabLabel = tabLabels[0];
    for (let idx = 0; idx < tabLabels.length; idx++) {
      const label = tabLabels[idx];
      await evalIframe(`(() => {
        const target = ${JSON.stringify(label)};
        const tabs = Array.from(document.querySelectorAll('[role="tab"]'));
        const el = tabs.find((n) => (n.getAttribute("aria-label") || n.textContent || "").trim().replace(/\\s+/g, " ").slice(0, 48) === target);
        if (el) el.click();
      })()`);
      await sleep(260);
      await evalIframe(`(() => {
        const scroller = Array.from(document.querySelectorAll("*")).find((el) => {
          const style = getComputedStyle(el);
          return /(auto|scroll)/.test(style.overflowY) && el.scrollHeight > el.clientHeight + 40;
        });
        if (scroller) scroller.scrollTop = 0;
        else window.scrollTo(0, 0);
      })()`);
      await sleep(120);
      const tabMetricsRaw = await evalIframe(COLLECT_METRICS_EXPRESSION);
      const tabMetrics: LayoutMetrics = { ...tabMetricsRaw, theme: "light" };
      const slug = label.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, "-").replace(/^-|-$/g, "").slice(0, 24) || `tab-${idx + 1}`;
      const shotPath = await screenshot(`tab-${String(idx + 1).padStart(2, "0")}-${slug}.png`);
      const tabWarnings: string[] = [];
      if (tabMetrics.horizontalOverflowPx > 2)
        tabWarnings.push(`Tab "${label}": horizontal overflow of ${tabMetrics.horizontalOverflowPx}px at 460px.`);
      if (tabMetrics.emptyRoot)
        tabWarnings.push(`Tab "${label}": rendered empty content.`);
      if (tabMetrics.svgTextOverlaps.length)
        tabWarnings.push(
          `Tab "${label}": overlapping SVG labels (${tabMetrics.svgTextOverlaps.map((o) => `"${o.a}"/"${o.b}"`).join(", ")}).`,
        );
      if (tabMetrics.svgTextClipped?.length)
        tabWarnings.push(`Tab "${label}": SVG text clipped at frame edge (${tabMetrics.svgTextClipped.join(", ")}).`);
      if (tabMetrics.clippedControls.length)
        tabWarnings.push(
          `Tab "${label}": clipped controls (${tabMetrics.clippedControls.map((c) => c.label).join(", ")}).`,
        );
      if (tabMetrics.tinyControls.length)
        tabWarnings.push(
          `Tab "${label}": undersized controls (<22px) (${tabMetrics.tinyControls.map((c) => `${c.label} ${c.width}x${c.height}`).join(", ")}).`,
        );
      if (tabMetrics.jargonLeaks.length)
        tabWarnings.push(`Tab "${label}": raw developer text (${tabMetrics.jargonLeaks.join(", ")}).`);
      if (tabMetrics.initialAlerts.length)
        tabWarnings.push(`Tab "${label}": alert shown (${tabMetrics.initialAlerts[0]}).`);
      tabReports.push({ index: idx + 1, label, metrics: tabMetrics, warnings: tabWarnings });
      tabScreenshots.push({ index: idx + 1, label, path: shotPath });
    }
    // Return to first tab before scroll + exploratory click checks
    if (initialTabLabel && tabLabels.length > 1) {
      await evalIframe(`(() => {
        const target = ${JSON.stringify(initialTabLabel)};
        const tabs = Array.from(document.querySelectorAll('[role="tab"]'));
        const el = tabs.find((n) => (n.getAttribute("aria-label") || n.textContent || "").trim().replace(/\\s+/g, " ").slice(0, 48) === target);
        if (el) el.click();
      })()`);
      await sleep(220);
    }

    // 5. Scrolled lower-section screenshot at 460x820
    await evalIframe(`(() => {
      const scroller = Array.from(document.querySelectorAll("*")).find((el) => {
        const style = getComputedStyle(el);
        return /(auto|scroll)/.test(style.overflowY) && el.scrollHeight > el.clientHeight + 80;
      });
      if (scroller) scroller.scrollTop = Math.min(540, scroller.scrollHeight - scroller.clientHeight);
      else window.scrollTo(0, 540);
    })()`);
    await sleep(220);
    const scrolledLightPng = await screenshot("04-scrolled-light.png");
    await evalIframe(`(() => {
      const scroller = Array.from(document.querySelectorAll("*")).find((el) => {
        const style = getComputedStyle(el);
        return /(auto|scroll)/.test(style.overflowY) && el.scrollHeight > el.clientHeight + 80;
      });
      if (scroller) scroller.scrollTop = 0;
      else window.scrollTo(0, 0);
    })()`);
    await sleep(150);

    // 6. Foolproof exploratory click smoke test at 460x820 (re-queries live DOM after each render)
    const clickTargets: Array<{ label: string; tag: string; isSvg: boolean }> =
      (await evalIframe(DISCOVER_CLICKS_EXPRESSION)) || [];
    const outcomes: ClickOutcome[] = [];
    for (const target of clickTargets) {
      const beforeStatus = await evalHost("window.__qaHost.status()");
      const beforeSnap = await evalIframe(
        `(() => {
          const root = document.getElementById("workbench") || document.body;
          return {
            html: root.innerHTML.slice(0, 6000),
            text: (root.innerText || "").slice(0, 3000),
            alerts: Array.from(document.querySelectorAll('[role="alert"]')).map((n) => (n.textContent || "").trim()).filter(Boolean),
          };
        })()`,
      );
      const clicked = await evalIframe(
        `(() => {
          const targetLabel = ${JSON.stringify(target.label)};
          const targetTag = ${JSON.stringify(target.tag)};
          const nodes = Array.from(document.querySelectorAll('button, [role="tab"], summary, svg [data-record], svg [data-index], svg circle[tabindex], svg [role="button"]'));
          const match = nodes.find((el) => {
            if (el.disabled || el.getAttribute("aria-disabled") === "true") return false;
            const style = getComputedStyle(el);
            if (style.display === "none" || style.visibility === "hidden" || style.pointerEvents === "none") return false;
            const label = (el.getAttribute("aria-label") || el.textContent || el.dataset?.record || el.tagName).trim().replace(/\\s+/g, " ").slice(0, 64);
            return el.tagName.toLowerCase() === targetTag && label === targetLabel;
          });
          if (!match) return false;
          if (typeof match.click === "function") match.click();
          else match.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
          return true;
        })()`,
      );
      if (!clicked) continue;
      await sleep(220);
      const afterStatus = await evalHost("window.__qaHost.status()");
      const afterSnap = await evalIframe(
        `(() => {
          const root = document.getElementById("workbench") || document.body;
          return {
            html: root.innerHTML.slice(0, 6000),
            text: (root.innerText || "").slice(0, 3000),
            alerts: Array.from(document.querySelectorAll('[role="alert"]')).map((n) => (n.textContent || "").trim()).filter(Boolean),
          };
        })()`,
      );
      const newAlerts = (afterSnap.alerts as string[]).filter(
        (alert) => !(beforeSnap.alerts as string[]).includes(alert),
      );
      outcomes.push({
        label: target.label,
        tag: target.tag,
        domChanged: afterSnap.text !== beforeSnap.text || afterSnap.html !== beforeSnap.html,
        draftAdded: afterStatus.draftCount > beforeStatus.draftCount,
        newAlerts,
      });
    }
    const afterClicksPng = await screenshot("05-after-clicks.png");

    // 5. Probe declared read tools over real MessageChannel
    const readToolProbes: ToolProbe[] = [];
    for (const tool of readTools) {
      const reply = await evalHost(`window.__qaHost.invokeTool(${JSON.stringify(tool.name)}, {})`);
      if (reply?.ok) {
        readToolProbes.push({
          tool: tool.name,
          ok: true,
          preview: JSON.stringify(reply.value).slice(0, 220),
        });
      } else {
        readToolProbes.push({
          tool: tool.name,
          ok: false,
          error: typeof reply?.value === "string" ? reply.value : JSON.stringify(reply?.value),
        });
      }
    }

    const finalHost = await evalHost("window.__qaHost.status()");
    const hardFailures: string[] = [];
    const warnings: string[] = [];

    if (!finalHost.ready) hardFailures.push("Workbench did not complete workbench:ready handshake.");
    if (declaredTools > 0 && !finalHost.toolsReady)
      hardFailures.push("Workbench declared tools in plugin.json but never sent tools-ready.");
    if (pageErrors.length)
      hardFailures.push(`Uncaught JS exception(s): ${pageErrors.slice(0, 3).join(" | ")}`);
    if (consoleErrors.length)
      hardFailures.push(`Console error(s): ${consoleErrors.slice(0, 3).join(" | ")}`);
    if (networkErrors.length)
      hardFailures.push(`Failed asset request(s): ${networkErrors.slice(0, 3).join(" | ")}`);
    if (narrowLight.emptyRoot)
      hardFailures.push("Workbench mounted with an empty root (no visible text or visual surface).");
    if (narrowLight.initialAlerts.length)
      hardFailures.push(`Error alert visible on initial load: ${narrowLight.initialAlerts[0]}`);
    for (const probe of readToolProbes) {
      if (!probe.ok) hardFailures.push(`Read tool ${probe.tool} failed: ${probe.error}`);
    }

    if (narrowLight.horizontalOverflowPx > 2)
      warnings.push(
        `Horizontal overflow of ${narrowLight.horizontalOverflowPx}px at 460px narrow sidebar width.`,
      );
    if (wideLight.horizontalOverflowPx > 2)
      warnings.push(
        `Horizontal overflow of ${wideLight.horizontalOverflowPx}px at 760px wide sidebar width.`,
      );
    if (!narrowLight.hasAboveFoldVisual)
      warnings.push(
        "No primary domain visual (<svg>/<canvas>/chart >= 150x80px) detected above the fold at 460px.",
      );
    if (narrowDark.appliedTheme !== "dark")
      warnings.push('Dark theme context did not set documentElement.dataset.theme="dark".');
    else if (
      narrowLight.bgLuminance !== null &&
      narrowDark.bgLuminance !== null &&
      narrowDark.bgLuminance > 0.45 &&
      Math.abs(narrowLight.bgLuminance - narrowDark.bgLuminance) < 0.15
    ) {
      warnings.push(
        `Dark mode background stayed bright (light lum=${narrowLight.bgLuminance}, dark lum=${narrowDark.bgLuminance}).`,
      );
    }
    if (narrowLight.svgTextOverlaps.length)
      warnings.push(
        `Overlapping SVG labels at 460px: ${narrowLight.svgTextOverlaps.map((o) => `"${o.a}" / "${o.b}"`).join(", ")}`,
      );
    if (narrowLight.svgTextClipped?.length)
      warnings.push(`SVG text clipped at 460px frame edge: ${narrowLight.svgTextClipped.join(", ")}`);
    if (narrowLight.clippedControls.length)
      warnings.push(
        `Clipped interactive control(s) at 460px: ${narrowLight.clippedControls.map((c) => c.label).join(", ")}`,
      );
    if (narrowLight.tinyControls.length)
      warnings.push(
        `Undersized interactive control(s) (<22px) at 460px: ${narrowLight.tinyControls.map((c) => `${c.label} (${c.width}x${c.height})`).join(", ")}`,
      );
    if (narrowLight.jargonLeaks.length)
      warnings.push(`Raw developer text visible in UI: ${narrowLight.jargonLeaks.join(", ")}`);
    if (narrowLight.interactiveCount === 0)
      warnings.push("No visible interactive controls found on screen.");
    const clicksWithVisualChange = outcomes.filter((o) => o.domChanged || o.draftAdded).length;
    if (outcomes.length > 0 && clicksWithVisualChange === 0)
      warnings.push("Exploratory clicks triggered no visible DOM or draft response.");
    const alertOnClick = outcomes.find((o) => o.newAlerts.length > 0);
    if (alertOnClick)
      warnings.push(`Clicking "${alertOnClick.label}" surfaced alert: ${alertOnClick.newAlerts[0]}`);

    for (const tabReport of tabReports) {
      for (const w of tabReport.warnings) warnings.push(w);
    }

    const status: WorkbenchQaReport["status"] = hardFailures.length
      ? "fail"
      : warnings.length
        ? "warn"
        : "pass";

    const report: WorkbenchQaReport = {
      schema: "codex-workbench.qa-report.v1",
      status,
      packageKey: key,
      packageDir: resolvedPkg,
      outDir,
      browser,
      handshake: {
        ready: Boolean(finalHost.ready),
        toolsReady: Boolean(finalHost.toolsReady),
        declaredTools,
        declaredReadTools: readTools.length,
      },
      runtimeErrors: { pageErrors, consoleErrors, networkErrors },
      views: { narrowLight, narrowDark, wideLight },
      interactions: {
        clicksAttempted: outcomes.length,
        clicksWithVisualChange,
        draftsCaptured: finalHost.drafts || [],
        outcomes,
      },
      readToolProbes,
      screenshots: {
        narrowLight: narrowLightPng,
        narrowDark: narrowDarkPng,
        wideLight: wideLightPng,
        scrolledLight: scrolledLightPng,
        afterClicks: afterClicksPng,
        tabs: tabScreenshots,
      },
      tabs: tabReports,
      hardFailures,
      warnings,
    };

    await fs.writeFile(
      path.join(outDir, "qa-report.json"),
      `${JSON.stringify(report, null, 2)}\n`,
      "utf8",
    );
    return report;
  } finally {
    cdp?.close();
    if (child && !child.killed) {
      child.kill("SIGKILL");
    }
    server.close();
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
}
