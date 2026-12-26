import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import readline from "node:readline";
import type { JsonRpcId, JsonRpcMessage } from "./protocol.js";
import { codexHome, config } from "../config.js";

export class CodexClient extends EventEmitter {
  private child?: ChildProcessWithoutNullStreams;
  private starting?: Promise<void>;
  private deliveryStarted = false;
  private id = 0;
  private readonly projectThreads = new Set<string>();
  private readonly legacyThreads = new Set<string>();
  private pending = new Map<
    JsonRpcId,
    { resolve: (value: any) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
  >();
  status: "starting" | "ready" | "error" | "stopped" = "stopped";
  userAgent = "Codex";

  constructor(private cwd: string) {
    super();
  }
  get pid() {
    return this.child?.pid;
  }

  isReadOnly(threadId: string) {
    return this.legacyThreads.has(threadId);
  }

  start(): Promise<void> {
    if (this.status === "ready") return Promise.resolve();
    if (this.starting) return this.starting;
    // A fresh delivery launch must go back through the parent's integrity checks.
    if (this.deliveryStarted) return Promise.reject(new Error("Reopen this workbench in Console"));
    this.deliveryStarted = Boolean(config.delivery);
    this.starting = this.startProcess().finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  private async startProcess() {
    if (this.status === "ready") return;
    if (this.status === "starting") throw new Error("Codex app-server is already starting");
    this.status = "starting";
    this.emit("status", this.status);
    const shell = !config.delivery && process.platform === "win32";
    const command =
      config.codexBin ??
      (shell ? process.env.ComSpec || process.env.COMSPEC || "cmd.exe" : "codex");
    const args = shell
      ? ["/d", "/s", "/c", "codex", "app-server", "--stdio"]
      : ["app-server", "--stdio"];
    const env: NodeJS.ProcessEnv = { ...process.env, CODEX_HOME: codexHome };
    if (config.delivery) {
      // The URL capability and launcher metadata must never reach the agent.
      for (const key of Object.keys(env))
        if (key.startsWith("CODEX_WEB_") || key.startsWith("HG_WORKBENCH_")) delete env[key];
    }
    const child = spawn(command, args, {
      cwd: this.cwd,
      env,
      windowsHide: true,
    });
    this.child = child;
    const lines = readline.createInterface({ input: child.stdout });
    lines.on("line", (line) => {
      if (this.child !== child) return;
      try {
        this.handle(JSON.parse(line));
      } catch {
        this.emit("warning", `Malformed app-server message: ${line.slice(0, 100)}`);
      }
    });
    child.stderr.on("data", (chunk) => this.emit("stderr", chunk.toString()));
    const failed = (error: Error) => {
      if (this.child !== child) return;
      this.status = "error";
      this.rejectPending(error);
      this.emit("status", this.status);
    };
    child.stdin.on("error", (error) => {
      if (this.child !== child) return;
      if (config.delivery) failed(error);
      else this.rejectPending(error);
    });
    if (config.delivery) {
      // The wrapper may still be alive even when its RPC transport has gone away.
      child.stdout.once("end", () => failed(new Error("Codex app-server closed its output")));
      child.stdout.once("error", failed);
      lines.once("error", failed);
    }
    child.on("error", failed);
    child.on("exit", (code) => {
      if (this.child !== child) return;
      this.child = undefined;
      this.status = code === 0 ? "stopped" : "error";
      this.rejectPending(new Error(`Codex exited (${code})`));
      this.emit("status", this.status);
    });
    try {
      const info = await this.request("initialize", {
        clientInfo: { name: "codex-web-harness", title: "Codex Web", version: "0.1.0" },
        capabilities: { experimentalApi: true, requestAttestation: false },
      });
      if (this.child !== child) throw new Error("Codex startup was cancelled");
      if (
        config.delivery &&
        (typeof info?.userAgent !== "string" ||
          (info.codexHome !== undefined && info.codexHome !== "/codex-home"))
      )
        throw new Error("Unexpected Codex initialization response");
      this.notify("initialized", {});
      this.userAgent = info.userAgent || this.userAgent;
      this.status = "ready";
      this.emit("status", this.status);
    } catch (error) {
      if (this.child === child) {
        await this.stop();
        this.status = "error";
        this.emit("status", this.status);
      }
      throw error;
    }
  }

  async ensureStarted() {
    if (this.status !== "ready") await this.start();
  }

  private handle(message: JsonRpcMessage) {
    if (message.id !== undefined && (message.result !== undefined || message.error)) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      message.error
        ? pending.reject(
            Object.assign(new Error(message.error.message), { code: message.error.code }),
          )
        : pending.resolve(message.result);
      return;
    }
    if (config.delivery) {
      if (message.id !== undefined) {
        // Delivery mode never grants a one-off permission or a persistent exception.
        if (message.method === "item/permissions/requestApproval")
          return this.respond(message.id, { permissions: {}, scope: "turn" });
        if (message.method?.endsWith("/requestApproval"))
          return this.respond(message.id, { decision: "decline" });
      }
      const threadId = message.params?.threadId;
      if (threadId !== undefined && !this.projectThreads.has(threadId)) return;
    }
    this.emit("message", message);
  }

  private send(message: JsonRpcMessage) {
    if (!this.child?.stdin.writable) throw new Error("Codex app-server is not running");
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }
  async request(method: string, params: Record<string, any> = {}) {
    if (!config.delivery) return this.rpc(method, params);
    // Never resume, inspect, interrupt or mutate an ID supplied only by the browser.
    // Enforce this at the RPC boundary for agents, pagination and background reads too.
    if (method === "thread/list") {
      if (params.parentThreadId !== undefined && !this.projectThreads.has(params.parentThreadId))
        throw new Error("Unknown parent thread");
      // Older sessions used the host project path. Accept only those
      // sessions or the fixed guest path inside this delivery's own home.
      params = { ...params, cwd: ["/work", this.cwd] };
    } else if (
      (method.startsWith("thread/") || method.startsWith("turn/")) &&
      method !== "thread/start" &&
      !this.projectThreads.has(params.threadId)
    ) {
      throw new Error("Session is unavailable in this project");
    }
    // Older rollouts embed the original host cwd and attachment paths in
    // messages. Read their history without loading it into an active agent.
    if (this.isReadOnly(params.threadId)) {
      if (method === "thread/resume") {
        method = "thread/read";
        params = { threadId: params.threadId, includeTurns: false };
      } else if (!["thread/read", "thread/items/list", "thread/turns/list"].includes(method))
        throw new Error("旧版会话的文件路径已变更，仅供查看。请新建会话。");
    }
    const result = await this.rpc(method, params);
    const inProject = (thread: any) => {
      if (
        !thread ||
        (thread.cwd !== "/work" && thread.cwd !== this.cwd) ||
        typeof thread.id !== "string" ||
        !/^[A-Za-z0-9_-]{1,160}$/.test(thread.id)
      )
        return false;
      // Host file APIs stay pinned to their validated project directory.
      if (thread.cwd === this.cwd) {
        if (method !== "thread/list" && method !== "thread/read") return false;
        this.legacyThreads.add(thread.id);
      }
      if (this.isReadOnly(thread.id)) thread.deliveryReadOnly = true;
      thread.cwd = this.cwd;
      return true;
    };
    if (method === "thread/list") {
      // Older servers can silently ignore a cwd filter.
      result.data = result.data.filter(inProject);
      for (const thread of result.data) this.projectThreads.add(thread.id);
    } else if (
      ["thread/start", "thread/resume", "thread/fork", "thread/read", "thread/unarchive"].includes(
        method,
      )
    ) {
      const thread = result.thread;
      if (
        !inProject(thread) ||
        (result.cwd !== undefined && result.cwd !== "/work") ||
        (method !== "thread/fork" && method !== "thread/start" && thread.id !== params.threadId)
      )
        throw new Error("Unexpected session workspace");
      this.projectThreads.add(thread.id);
    } else if (method === "thread/delete") this.projectThreads.delete(params.threadId);
    return result;
  }

  private rpc(method: string, params: Record<string, any>) {
    if (this.pending.size >= 64) return Promise.reject(new Error("Codex is busy; retry shortly"));
    const id = ++this.id;
    return new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          Object.assign(new Error(`${method} timed out`), {
            deliveryUnknown: method === "turn/start",
          }),
        );
      }, 60_000);
      timer.unref();
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.send({ id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }
  notify(method: string, params: Record<string, any> = {}) {
    this.send({ method, params });
  }
  respond(id: JsonRpcId, result: any) {
    this.send({ id, result });
  }
  private rejectPending(error: Error) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }
  async stop() {
    const child = this.child;
    this.child = undefined;
    this.rejectPending(new Error("Codex app-server stopped"));
    if (this.status !== "stopped") {
      this.status = "stopped";
      this.emit("status", this.status);
    }
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
    await new Promise<void>((resolve) => {
      let settled = false;
      let timer: NodeJS.Timeout;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve();
      };
      child.once("exit", finish);
      child.kill("SIGTERM");
      timer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        finish();
      }, 3000);
    });
  }
}
